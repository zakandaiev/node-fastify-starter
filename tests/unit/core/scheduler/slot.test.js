import { assertSchedule, readSchedulePeriodMs, readSlotStart } from '#core/scheduler/slot.js';
import { convertStringToMs, toDate, toTimestamp } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const LABEL = 'config.schedule.jobs["task.cleanup"].schedule';

const MINUTE_MS = convertStringToMs('1m');
const HOUR_MS = convertStringToMs('1h');
const DAY_MS = convertStringToMs('1d');
const WEEK_MS = convertStringToMs('1w');

const MONDAY = 1;
const CANARY_HOUR = 9;

const VALID = Object.freeze([
  { every: '5m' },
  { every: '1.5h' },
  { every: '1h', offset: '0s' },
  { every: '1h', offset: '59.999m' },
  { every: '1w', offset: '105h' },
  { dailyAt: '00:00' },
  { dailyAt: '03:10' },
  { dailyAt: '23:59' },
  Object.assign(Object.create(null), { every: '1d' }),
]);

function at(iso) {
  return toTimestamp(iso);
}

function assertRefused(schedule, message) {
  assert.throws(() => assertSchedule(schedule, LABEL), (error) => error instanceof TypeError
    && error.message.startsWith(`${LABEL} requires `)
    && message.test(error.message), JSON.stringify(schedule));
}

// Moments spread over a few years, at no round time of day.
function sampleMoments(count) {
  const startMs = at('2025-03-01T00:00:00.000Z');
  const stepMs = 7 * DAY_MS + 13 * HOUR_MS + 17 * MINUTE_MS + 19;

  return Array.from({ length: count }, (unused, index) => startMs + index * stepMs);
}

describe('assertSchedule', () => {
  test('takes { every }, { every, offset } with an offset from zero to below every, and { dailyAt } from 00:00 to 23:59', () => {
    VALID.forEach((schedule) => assert.equal(assertSchedule(schedule, LABEL), true, JSON.stringify(schedule)));
  });

  test('refuses what is not one of the three forms, naming the label', () => {
    class Schedule {
      every = '5m';
    }

    [
      undefined,
      null,
      '5m',
      ['5m'],
      {},
      new Schedule(),
      { offset: '1m' },
      { every: '5m', extra: true },
      { every: '5m', dailyAt: '03:10' },
      { dailyAt: '03:10', offset: '1m' },
      { daily: '03:10' },
    ].forEach((schedule) => assertRefused(schedule, /requires a schedule: \{ every \}, \{ every, offset \} or \{ dailyAt \}$/));
  });

  test('refuses an every that is not a duration above zero', () => {
    ['0s', '-1m', '0.0001s', '5', '5 minutes', 5, null, undefined].forEach((every) => {
      assertRefused({ every }, /requires every to be a duration above zero$/);
    });
  });

  test('refuses an offset that is not a duration from zero to below every, or that is given as undefined', () => {
    ['1h', '2h', '-1s', 'soon', 60, null, undefined].forEach((offset) => {
      assertRefused({ every: '1h', offset }, /requires offset to be a duration from zero to below every$/);
    });
  });

  test('refuses a dailyAt that is not a time of day in the form HH:MM', () => {
    ['24:00', '23:60', '3:10', '03:1', '03:10:00', '0310', ' 03:10', '03:10 ', '03:10Z', 310, ['03:10'], null].forEach((dailyAt) => {
      assertRefused({ dailyAt }, /requires dailyAt to be a time of day "HH:MM" from 00:00 to 23:59, in UTC$/);
    });
  });
});

describe('readSchedulePeriodMs', () => {
  test('gives every in milliseconds, and a day for dailyAt', () => {
    assert.equal(readSchedulePeriodMs({ every: '5m' }), 5 * MINUTE_MS);
    assert.equal(readSchedulePeriodMs({ every: '1w', offset: '105h' }), WEEK_MS);
    assert.equal(readSchedulePeriodMs({ dailyAt: '03:10' }), DAY_MS);
  });

  test('throws a TypeError naming itself for what is not a schedule', () => {
    assert.throws(() => readSchedulePeriodMs({ every: '0s' }), /^TypeError: readSchedulePeriodMs\(schedule\) requires every/);
    assert.throws(() => readSchedulePeriodMs(null), /^TypeError: readSchedulePeriodMs\(schedule\) requires a schedule/);
  });
});

describe('readSlotStart', () => {
  test('gives the latest start of a slot of every at or before the moment, the slots counted from the epoch', () => {
    const schedule = { every: '15m' };

    assert.equal(readSlotStart(schedule, at('2026-11-29T10:14:59.999Z')), at('2026-11-29T10:00:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T10:15:00.000Z')), at('2026-11-29T10:15:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T10:29:59.999Z')), at('2026-11-29T10:15:00.000Z'));
    assert.equal(readSlotStart(schedule, 0), 0);
  });

  test('moves the slots of every by the offset', () => {
    const schedule = { every: '15m', offset: '7m' };

    assert.equal(readSlotStart(schedule, at('2026-11-29T10:06:59.999Z')), at('2026-11-29T09:52:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T10:07:00.000Z')), at('2026-11-29T10:07:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T10:21:59.999Z')), at('2026-11-29T10:07:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T10:22:00.000Z')), at('2026-11-29T10:22:00.000Z'));
  });

  test('puts the slots of { every: "1w", offset: "105h" } on Mondays at 09:00 UTC: the epoch was a Thursday', () => {
    const schedule = { every: '1w', offset: '105h' };

    assert.equal(readSlotStart(schedule, at('2026-11-30T09:00:00.000Z')), at('2026-11-30T09:00:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-30T08:59:59.999Z')), at('2026-11-23T09:00:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-12-07T08:59:59.999Z')), at('2026-11-30T09:00:00.000Z'));

    sampleMoments(200).forEach((nowMs) => {
      const slot = toDate(readSlotStart(schedule, nowMs));

      assert.deepEqual([slot.getUTCDay(), slot.getUTCHours(), slot.getUTCMinutes()], [MONDAY, CANARY_HOUR, 0], slot.toISOString());
    });
  });

  test('gives the slot of dailyAt of the same day once its time has come, and that of the day before until then', () => {
    const schedule = { dailyAt: '03:10' };

    assert.equal(readSlotStart(schedule, at('2026-11-29T03:10:00.000Z')), at('2026-11-29T03:10:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T03:09:59.999Z')), at('2026-11-28T03:10:00.000Z'));
    assert.equal(readSlotStart(schedule, at('2026-11-29T23:59:59.999Z')), at('2026-11-29T03:10:00.000Z'));
    assert.equal(readSlotStart({ dailyAt: '00:00' }, at('2026-11-29T00:00:00.000Z')), at('2026-11-29T00:00:00.000Z'));
    assert.equal(readSlotStart({ dailyAt: '23:59' }, at('2026-11-29T23:58:59.999Z')), at('2026-11-28T23:59:00.000Z'));
  });

  test('reads dailyAt as a period of a day moved by the time of day', () => {
    sampleMoments(200).forEach((nowMs) => {
      assert.equal(readSlotStart({ dailyAt: '03:10' }, nowMs), readSlotStart({ every: '1d', offset: '190m' }, nowMs));
    });
  });

  test('gives a moment at most one period back, and a start of a slot for every moment of its slot', () => {
    const schedule = { every: '45m', offset: '10m' };
    const periodMs = readSchedulePeriodMs(schedule);

    sampleMoments(200).forEach((nowMs) => {
      const slotMs = readSlotStart(schedule, nowMs);

      assert.ok(slotMs <= nowMs && nowMs - slotMs < periodMs, `${nowMs} -> ${slotMs}`);
      assert.equal(readSlotStart(schedule, slotMs), slotMs);
      assert.equal(readSlotStart(schedule, slotMs + periodMs - 1), slotMs);
    });
  });

  test('throws a TypeError naming itself for a schedule or a moment it cannot read', () => {
    assert.throws(() => readSlotStart({ every: '0s' }, 0), /^TypeError: readSlotStart\(schedule, nowMs\) requires every/);

    [Number.NaN, Infinity, '1000', null, undefined, new Date()].forEach((nowMs) => {
      assert.throws(() => readSlotStart({ every: '1m' }, nowMs), /^TypeError: readSlotStart\(schedule, nowMs\) requires nowMs: a moment in milliseconds$/, String(nowMs));
    });
  });
});
