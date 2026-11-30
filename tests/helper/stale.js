import { isExpired } from '#utils/date.js';
import { uuidTimestamp, uuidv7 } from '#utils/id.js';

// The first 48 bits of a UUIDv7 are the milliseconds it was made at: 8 hex digits, a hyphen, 4 more.
const TIME_DIGITS = 12;
const TIME_HIGH_DIGITS = 8;
const TAIL_START = 13;

// A run that was killed leaves its databases and its Redis keys behind: the next run removes those older than this.
export const STALE_AFTER = '1h';

// A UUIDv7 as uuidv7() would have made it at that moment: a name dated in the past, or in the future.
export function uuidv7At(ms) {
  const time = ms.toString(16).padStart(TIME_DIGITS, '0');

  return `${time.slice(0, TIME_HIGH_DIGITS)}-${time.slice(TIME_HIGH_DIGITS)}${uuidv7().slice(TAIL_START)}`;
}

// The moment is the UUIDv7 the name carries. A name without one is not of the tests' making and is left alone.
export function isStaleId(id) {
  const createdAt = uuidTimestamp(id);

  return createdAt !== null && isExpired(createdAt, STALE_AFTER);
}
