import { isExpired } from '#utils/date.js';
import { uuidTimestamp, uuidv7 } from '#utils/id.js';

// The first 48 bits of a UUIDv7 are the milliseconds it was made at: 8 hex digits, a hyphen, 4 more.
const TIME_DIGITS = 12;
const TIME_HIGH_DIGITS = 8;
const TAIL_START = 13;

// Only what a killed run left is this old: what the files that run beside this one have made is younger.
export const STALE_AFTER = '1h';

export function uuidv7At(ms) {
  const time = ms.toString(16).padStart(TIME_DIGITS, '0');

  return `${time.slice(0, TIME_HIGH_DIGITS)}-${time.slice(TIME_HIGH_DIGITS)}${uuidv7().slice(TAIL_START)}`;
}

export function isStaleId(id) {
  const createdAt = uuidTimestamp(id);

  return createdAt !== null && isExpired(createdAt, STALE_AFTER);
}
