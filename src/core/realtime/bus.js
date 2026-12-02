import { getContext } from '#core/context/index.js';
import { publish, REDIS_FAILURE } from '#core/redis/index.js';
import { assertUuid, isUuid } from '#utils/id.js';

// The doorbell of the streams: a message is the id of a user whose feeds have something new, never the news itself,
// which every stream reads from the database by its own cursor.
export const REALTIME_WAKE_CHANNEL = 'realtime:wake';

// After the commit of what it tells of. A wake that does not reach Redis reaches the streams of this process at once,
// and those of the others at their next catch-up.
export async function wakeStreams(userId) {
  assertUuid(userId, 'wakeStreams(userId)', 'a user');

  const { redis, realtime } = getContext();

  if ((await publish(REALTIME_WAKE_CHANNEL, userId, { redis })) !== REDIS_FAILURE) {
    return true;
  }

  realtime?.wake(userId);

  return false;
}

// A message of another process, or of an older version of this one: null for anything but the id of a user.
export function readWakeMessage(message) {
  return isUuid(message)
    ? message
    : null;
}
