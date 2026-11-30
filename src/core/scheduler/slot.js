import { convertStringToMs, isPositiveDuration, readDurationMs } from '#utils/date.js';
import { findUnknownKey } from '#utils/object.js';
import { isNumber, isObject, isString } from '#utils/type.js';

const DAY_MS = convertStringToMs('1d');
const HOUR_MS = convertStringToMs('1h');
const MINUTE_MS = convertStringToMs('1m');

const EVERY_KEYS = Object.freeze(['every', 'offset']);
const DAILY_KEYS = Object.freeze(['dailyAt']);

// From 00:00 to 23:59: "24:00" would be the midnight of the next day.
const DAILY_AT_REGEXP = /^(?<hours>[01]\d|2[0-3]):(?<minutes>[0-5]\d)$/;

function hasOnlyKeys(schedule, required, keys) {
  return Object.hasOwn(schedule, required) && findUnknownKey(schedule, keys) === undefined;
}

function isDailySchedule(schedule) {
  return hasOnlyKeys(schedule, 'dailyAt', DAILY_KEYS);
}

function assertDailyAt(schedule, label) {
  if (!isString(schedule.dailyAt) || !DAILY_AT_REGEXP.test(schedule.dailyAt)) {
    throw new TypeError(`${label} requires dailyAt to be a time of day "HH:MM" from 00:00 to 23:59, in UTC`);
  }

  return true;
}

function assertEvery(schedule, label) {
  if (!isPositiveDuration(schedule.every)) {
    throw new TypeError(`${label} requires every to be a duration above zero`);
  }

  if (!Object.hasOwn(schedule, 'offset')) {
    return true;
  }

  const offsetMs = readDurationMs(schedule.offset);

  if (offsetMs === null || offsetMs < 0 || offsetMs >= convertStringToMs(schedule.every)) {
    throw new TypeError(`${label} requires offset to be a duration from zero to below every`);
  }

  return true;
}

export function assertSchedule(schedule, label) {
  if (!isObject(schedule) || !(isDailySchedule(schedule) || hasOnlyKeys(schedule, 'every', EVERY_KEYS))) {
    throw new TypeError(`${label} requires a schedule: { every }, { every, offset } or { dailyAt }`);
  }

  return isDailySchedule(schedule)
    ? assertDailyAt(schedule, label)
    : assertEvery(schedule, label);
}

function readDailyParts(schedule) {
  const { hours, minutes } = DAILY_AT_REGEXP.exec(schedule.dailyAt).groups;

  return { periodMs: DAY_MS, offsetMs: Number(hours) * HOUR_MS + Number(minutes) * MINUTE_MS };
}

function readParts(schedule, signature) {
  assertSchedule(schedule, signature);

  if (isDailySchedule(schedule)) {
    return readDailyParts(schedule);
  }

  return {
    periodMs: convertStringToMs(schedule.every),
    offsetMs: Object.hasOwn(schedule, 'offset')
      ? convertStringToMs(schedule.offset)
      : 0,
  };
}

export function readSchedulePeriodMs(schedule) {
  return readParts(schedule, 'readSchedulePeriodMs(schedule)').periodMs;
}

// The slots of "every" count from 1970-01-01T00:00:00Z moved by the offset, those of "dailyAt" from each midnight.
export function readSlotStart(schedule, nowMs) {
  const signature = 'readSlotStart(schedule, nowMs)';
  const { periodMs, offsetMs } = readParts(schedule, signature);

  if (!isNumber(nowMs)) {
    throw new TypeError(`${signature} requires nowMs: a moment in milliseconds`);
  }

  return Math.floor((nowMs - offsetMs) / periodMs) * periodMs + offsetMs;
}
