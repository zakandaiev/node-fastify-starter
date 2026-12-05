import { getContext } from '#core/context/index.js';
import {
  alertChannelFailure,
  alertMissedDevice,
  alertRefusedSubscription,
  CHANNEL_FAILURE,
} from '#core/notification/channels/failure.js';
import {
  describeProviderFailure,
  FAILURE_DESCRIPTION_SEPARATOR,
  FAN_OUT_CHANNELS,
  NOTIFICATION_PROVIDERS,
  readProviderSettings,
  REASON_PAIR_SEPARATOR,
  toReasonPair,
} from '#core/notification/providers/index.js';
import { unique } from '#utils/array.js';
import { settleAll } from '#utils/async.js';
import { isUuid } from '#utils/id.js';
import {
  isFunction,
  isNonEmptyArray,
  isObject,
  isString,
} from '#utils/type.js';

const SIGNATURE = 'sendToSubscriptions(channelName, message, subscriptions, { row, expiresAt, deleteSubscription, providers })';

// The failures a later attempt may get past: beside a device that took the message they are lost, not retried.
const MISSED_KINDS = Object.freeze([CHANNEL_FAILURE.TEMPORARY, CHANNEL_FAILURE.UNKNOWN]);

const DELETED_MESSAGE = 'A push subscription is deleted: its provider refused it for good';
const DELETE_FAILED_MESSAGE = 'A push subscription its provider refused for good could not be deleted: the next send to it deletes it';

function listDistinct(failures, describe) {
  return unique(failures.map(describe)).sort();
}

function readKind(failures) {
  if (failures.every((failure) => failure.kind === CHANNEL_FAILURE.PERMANENT)) {
    return CHANNEL_FAILURE.PERMANENT;
  }

  return failures.some((failure) => failure.kind === CHANNEL_FAILURE.UNKNOWN)
    ? CHANNEL_FAILURE.UNKNOWN
    : CHANNEL_FAILURE.TEMPORARY;
}

// No device took the message: the row is cancelled once each refused it for good, each deleted with a line of the log or
// a warning as it went, and retried otherwise. The reason holds each pair of a provider and its reason once, in order:
// an outage gives the same reason on one device and on three, and the alerts of the row are deduped by it.
export class FanOutError extends Error {
  constructor(channelName, failures) {
    const providers = new Set(failures.map((failure) => failure.provider));
    const kind = readKind(failures);

    super(`No device of the ${channelName} channel took the message: ${listDistinct(failures, describeProviderFailure).join(FAILURE_DESCRIPTION_SEPARATOR)}`);
    this.name = 'FanOutError';
    this.kind = kind;
    this.reason = listDistinct(failures, toReasonPair).join(REASON_PAIR_SEPARATOR);
    this.provider = providers.size === 1
      ? failures[0].provider
      : undefined;
    this.isRoutine = kind === CHANNEL_FAILURE.PERMANENT;
  }
}

export function classifyFanOutError(error) {
  if (!(error instanceof FanOutError)) {
    return { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
  }

  return {
    kind: error.kind,
    reason: error.reason,
    provider: error.provider,
    isRoutine: error.isRoutine,
  };
}

// The outcome is the send's whatever happens here: a throw would retry the row, and every device that took the message
// would get it again.
async function deleteQuietly(fanOut, subscription, failure) {
  const { log } = getContext();
  const fields = {
    notificationId: fanOut.row.id,
    subscriptionId: subscription.id,
    provider: failure.provider,
    reason: failure.reason,
  };

  try {
    const isDeleted = await fanOut.deleteSubscription(subscription);

    if (isDeleted) {
      log.info(fields, DELETED_MESSAGE);
    }

    return isDeleted;
  } catch (err) {
    log.error({ err, ...fields }, DELETE_FAILED_MESSAGE);

    return false;
  }
}

async function settleFailure(fanOut, subscription, failure) {
  if (failure.kind === CHANNEL_FAILURE.REFUSED) {
    await alertChannelFailure(fanOut.row, failure, failure.error);
  }

  if (failure.kind === CHANNEL_FAILURE.PERMANENT) {
    await deleteQuietly(fanOut, subscription, failure);
  }

  if (failure.kind === CHANNEL_FAILURE.PERMANENT && failure.isRoutine !== true) {
    await alertRefusedSubscription(fanOut.row, failure, failure.error);
  }

  return failure;
}

async function sendToSubscription(fanOut, subscription) {
  const provider = fanOut.providers[subscription.provider];

  try {
    await provider.send(fanOut.message, subscription, {
      settings: readProviderSettings(fanOut.config, provider),
      config: fanOut.config,
      notificationId: fanOut.row.id,
      notificationType: fanOut.row.type,
      expiresAt: fanOut.expiresAt,
    });

    return null;
  } catch (error) {
    return settleFailure(fanOut, subscription, { provider: provider.id, ...provider.classify(error), error });
  }
}

// Each way a device failed beside one that took the message, once: an outage on three devices of a user is one alert.
function alertMissedDevices(row, failures) {
  const missed = failures.filter((failure) => MISSED_KINDS.includes(failure.kind));

  return settleAll(unique(missed, describeProviderFailure).map((failure) => alertMissedDevice(row, failure, failure.error)));
}

function isSubscriptionOf(channelName, providers, subscription) {
  return isObject(subscription)
    && isString(subscription.provider)
    && Object.hasOwn(providers, subscription.provider)
    && providers[subscription.provider].channel === channelName;
}

function assertFanOut(channelName, message, subscriptions, { row, deleteSubscription, providers }) {
  const isValid = FAN_OUT_CHANNELS.includes(channelName)
    && isObject(message)
    && isObject(providers)
    && isNonEmptyArray(subscriptions)
    && subscriptions.every((subscription) => isSubscriptionOf(channelName, providers, subscription))
    && isUuid(row?.id)
    && isFunction(deleteSubscription);

  if (!isValid) {
    throw new TypeError(`${SIGNATURE} requires a fan-out channel, the rendered message, the subscriptions of the recipient, each of a provider of the channel, the row the drain holds and the delete of a subscription its provider refused for good`);
  }

  return true;
}

export async function sendToSubscriptions(channelName, message, subscriptions, {
  row,
  expiresAt,
  deleteSubscription,
  providers = NOTIFICATION_PROVIDERS,
} = {}) {
  assertFanOut(channelName, message, subscriptions, { row, deleteSubscription, providers });

  const fanOut = {
    message,
    row,
    expiresAt,
    deleteSubscription,
    providers,
    config: getContext().config,
  };
  const outcomes = await settleAll(subscriptions.map((subscription) => sendToSubscription(fanOut, subscription)));
  const failures = outcomes.filter((failure) => failure !== null);

  if (failures.length === subscriptions.length) {
    throw new FanOutError(channelName, failures);
  }

  await alertMissedDevices(row, failures);

  return { sentCount: subscriptions.length - failures.length };
}
