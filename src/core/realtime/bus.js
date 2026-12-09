import { getContext } from '#core/context/index.js';
import { publish, REDIS_FAILURE } from '#core/redis/index.js';
import { assertUuid, isUuid } from '#utils/id.js';

export const REALTIME_WAKE_CHANNEL = 'realtime:wake';

// After the commit of what it tells of.
export async function wakeStreams(userId) {
  assertUuid(userId, 'wakeStreams(userId)', 'a user');

  const { redis, realtime } = getContext();

  if ((await publish(REALTIME_WAKE_CHANNEL, userId, { redis })) !== REDIS_FAILURE) {
    return true;
  }

  realtime?.wake(userId);

  return false;
}

export function readWakeMessage(message) {
  return isUuid(message)
    ? message
    : null;
}
