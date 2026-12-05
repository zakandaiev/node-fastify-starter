import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { getContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { readRowAddress } from '#core/notification/address.js';
import { alertChannelFailure, CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { findNotificationChannel, listSendingChannels } from '#core/notification/channels/index.js';
import { notify } from '#core/notification/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { findNotifiedUser, findSendableRecipient, isMutedFor } from '#core/notification/recipient.js';
import { renderNotification } from '#core/notification/render.js';
import { findNotificationTemplate, NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { createOutboxDrain, OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { isProviderMessageId } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { USER_STATUS } from '#enums/user-status.js';
import { isPast, toDate } from '#utils/date.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';

// Why a row was cancelled, as its last_error keeps it; a refusal of the recipient keeps the reason of its channel.
export const NOTIFICATION_CANCEL_REASON = Object.freeze({
  USER_GONE: 'user-gone',
  USER_BLOCKED: 'user-blocked',
  MUTED: 'muted',
  NO_RECIPIENT: 'no-recipient',
  UNSUPPORTED: 'unsupported',
  EXPIRED: 'expired',
  REPLACED: 'replaced',
});

// A payload that names its end, such as that of a code, is of no use later: a row retried past it is cancelled, not sent.
const EXPIRES_AT_FIELD = 'expiresAt';

const MARK_FAILED_MESSAGE = 'The undeliverable mark of a contact could not be written: the next send writes it';
const UNDELIVERABLE_KEY_PREFIX = 'undeliverable:';

const KEY_SEPARATOR = ':';

function readFilter() {
  return {
    types: Object.keys(NOTIFICATION_TEMPLATES),
    channels: listSendingChannels(getContext().config),
  };
}

function cancel(reason) {
  return { status: OUTBOX_OUTCOME.CANCELLED, reason };
}

// The cause the alert of a row that fails for good is deduped by: what the channel made of the error, never the reply of
// the server, which names the recipient and the session.
function readFailureCause({ kind, reason }, error) {
  return [kind, reason ?? error?.code, error?.responseCode].join(KEY_SEPARATOR);
}

async function readFailure(channel, row, error) {
  const failure = channel.classify(error);

  await alertChannelFailure(row, failure, error);

  return failure.kind === CHANNEL_FAILURE.PERMANENT
    ? cancel(failure.reason)
    : { status: OUTBOX_OUTCOME.RETRY, error, cause: readFailureCause(failure, error) };
}

// The outcome is the send's whatever happens here: a throw would make a refusal a retry and a delivery a second one.
async function writeMarkQuietly(write, userId) {
  try {
    return await write();
  } catch (err) {
    getContext().log.error({ err, userId }, MARK_FAILED_MESSAGE);

    return false;
  }
}

export function readNoticePayload(channel, { recipient }) {
  return channel.isAddressNamed === true
    ? { [channel.contact]: recipient }
    : {};
}

// A new mark and its notice in the inbox commit together: a notice that failed is written by the next refusal, which
// still finds no mark.
function markRefused(channel, marked, row) {
  if (!isFunction(channel.markRefused)) {
    return false;
  }

  return withTransaction(async () => {
    const isMarked = await channel.markRefused(marked);

    if (isMarked && channel.undeliverableType !== undefined) {
      await notify({
        to: { userId: marked.userId },
        type: channel.undeliverableType,
        payload: readNoticePayload(channel, marked),
        channels: [NOTIFICATION_CHANNEL.WEB],
        dedupKey: `${UNDELIVERABLE_KEY_PREFIX}${row.id}`,
      });
    }

    return isMarked;
  }, SESSION_TRANSACTION);
}

function markDelivered(channel, marked) {
  return isFunction(channel.markDelivered)
    ? channel.markDelivered(marked)
    : false;
}

// The provider that took the message and its id for it, from a channel with providers; null from the others. An id its
// column cannot hold is left out: the message has gone, and a record that fails on it would have the row sent again.
function readDelivery(sent) {
  if (!isObject(sent) || !isNonEmptyString(sent.provider)) {
    return null;
  }

  return {
    provider: sent.provider,
    providerMessageId: isProviderMessageId(sent.providerMessageId)
      ? sent.providerMessageId
      : null,
  };
}

async function send(channel, row, {
  message,
  recipient,
  user,
  expiresAt,
}) {
  const marked = { userId: row.userId, user, recipient };
  let sent;

  try {
    sent = await channel.send(message, recipient, { row, expiresAt });
  } catch (error) {
    const outcome = await readFailure(channel, row, error);

    if (outcome.status === OUTBOX_OUTCOME.CANCELLED) {
      await writeMarkQuietly(() => markRefused(channel, marked, row), row.userId);
    }

    return outcome;
  }

  await writeMarkQuietly(() => markDelivered(channel, marked), row.userId);

  return { status: OUTBOX_OUTCOME.SUCCESS, delivery: readDelivery(sent) };
}

export function readRowEnd(channel, row, config) {
  const payloadEnd = toDate(row.payload?.[EXPIRES_AT_FIELD]);
  const channelEnd = isFunction(channel.readEndsAt)
    ? channel.readEndsAt(row, config)
    : null;

  if (channelEnd === null || (payloadEnd !== null && payloadEnd < channelEnd)) {
    return payloadEnd;
  }

  return channelEnd;
}

function renderRow(row, user) {
  return renderNotification({
    type: row.type,
    channel: row.channel,
    payload: row.payload,
    locale: resolveLocale(user.locale, row.payload?.locale),
    timeZone: user.timezone,
  });
}

// A template that throws is a temporary failure, which the drain retries: the next release may fix it. The report of an
// attempt whose outcome was unknown may come before the retry: what it says reached the recipient is not sent again.
async function processRow(row) {
  if (row.deliveredAt) {
    return { status: OUTBOX_OUTCOME.SUCCESS, delivery: null };
  }

  // As the user is at the moment of the send, not as notify() found them: blocked, unconfirmed or muted meanwhile, they
  // get nothing.
  const user = await findNotifiedUser(row.userId);

  if (user === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.USER_GONE);
  }

  if (user.status !== USER_STATUS.ACTIVE) {
    return cancel(NOTIFICATION_CANCEL_REASON.USER_BLOCKED);
  }

  const { config } = getContext();
  const channel = findNotificationChannel(row.channel);
  const expiresAt = readRowEnd(channel, row, config);

  if (isPast(expiresAt)) {
    return cancel(NOTIFICATION_CANCEL_REASON.EXPIRED);
  }

  if (isMutedFor(findNotificationTemplate(row.type), channel, user)) {
    return cancel(NOTIFICATION_CANCEL_REASON.MUTED);
  }

  const recipient = await findSendableRecipient(channel, user, { address: readRowAddress(row.payload), config });

  if (recipient === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.NO_RECIPIENT);
  }

  const message = renderRow(row, user);

  if (message === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.UNSUPPORTED);
  }

  return send(channel, row, {
    message,
    recipient,
    user,
    expiresAt,
  });
}

// One for each worker process: the drain holds the rows that were sent and not recorded yet.
export function createNotificationDrain() {
  return createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter, processRow });
}
