import { DELIVERY_FAILURE } from '#core/alert/channels/delivery.js';
import { findEnabledChannels } from '#core/alert/channels/index.js';
import { alert } from '#core/alert/index.js';
import { getContext } from '#core/context/index.js';
import { assertSignal, sleep } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { isDate } from 'node:util/types';

const SIGNATURE = 'sendAlertCanary({ slot, signal })';

const TITLE = 'Alert canary';
const DEDUPE_PREFIX = 'alert-canary:';
const MESSAGE = 'The weekly check of the alert path: a week without this message means that alerts do not arrive';

const NO_CHANNEL_MESSAGE = 'The alert canary has no channel to check: none has its settings (APP_ALERT_*)';
const UNDELIVERED_MESSAGE = 'The alert canary did not reach every channel';

const LIST_SEPARATOR = ', ';

function assertCanary({ slot, signal }) {
  if (!isDate(slot) || Number.isNaN(slot.getTime())) {
    throw new TypeError(`${SIGNATURE} requires slot to be a valid Date: the start of the slot the canary is for`);
  }

  return assertSignal(signal, SIGNATURE);
}

// A channel the alert never reached is missing from its result: the alert itself failed, and logged why.
function describeUndelivered(names, channels) {
  return names
    .filter((name) => !channels[name]?.isDelivered)
    .map((name) => `${name} (${channels[name]?.reason ?? DELIVERY_FAILURE.FAILED})`);
}

async function sendCanary({ slot, signal, names }) {
  signal?.throwIfAborted();

  const result = await alert({
    title: TITLE,
    dedupeKey: `${DEDUPE_PREFIX}${slot.toISOString()}`,
    isSilent: true,
    error: { message: MESSAGE },
  });

  if (result.isDeduped) {
    return { count: 0 };
  }

  if (result.isThrottled) {
    await sleep(convertStringToMs(getContext().config.alert.throttleWindow), { signal });

    return sendCanary({ slot, signal, names });
  }

  const undelivered = describeUndelivered(names, result.channels);

  if (undelivered.length) {
    throw new Error(`${UNDELIVERED_MESSAGE}: ${undelivered.join(LIST_SEPARATOR)}`);
  }

  return { count: Object.values(result.channels).filter((outcome) => outcome.isDelivered).length };
}

export async function sendAlertCanary({ slot, signal } = {}) {
  assertCanary({ slot, signal });

  const names = findEnabledChannels(getContext().config.alert).map((channel) => channel.name);

  if (!names.length) {
    throw new Error(NO_CHANNEL_MESSAGE);
  }

  return sendCanary({ slot, signal, names });
}
