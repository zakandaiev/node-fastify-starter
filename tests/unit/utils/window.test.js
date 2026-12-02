import { addWindowCount, takeWindowSlot } from '#utils/window.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const WINDOW_MS = 1000;
const MAX = 3;

describe('takeWindowSlot', () => {
  test('lets the first event of a window pass and counts the rest of it', () => {
    const windows = new Map();

    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 }), { isAllowed: true, suppressedCount: 0 });
    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 10 }), { isAllowed: false, suppressedCount: 0 });
    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 999 }), { isAllowed: false, suppressedCount: 0 });
    assert.equal(windows.get('a').suppressedCount, 2);
  });

  test('gives the first event after the window the count of those held back', () => {
    const windows = new Map();

    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 });
    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 10 });
    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 20 });

    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: WINDOW_MS }), { isAllowed: true, suppressedCount: 2 });
    assert.equal(windows.get('a').suppressedCount, 0);
  });

  test('keeps the windows of two keys apart', () => {
    const windows = new Map();

    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 });

    assert.equal(takeWindowSlot(windows, 'b', { windowMs: WINDOW_MS, now: 10 }).isAllowed, true);
  });

  test('lets the first max events of a window pass and counts the rest of it', () => {
    const windows = new Map();

    [0, 10, 20].forEach((now) => {
      assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now, max: MAX }), { isAllowed: true, suppressedCount: 0 }, String(now));
    });
    [30, WINDOW_MS - 1].forEach((now) => {
      assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now, max: MAX }), { isAllowed: false, suppressedCount: 0 }, String(now));
    });
    assert.deepEqual(windows.get('a'), { until: WINDOW_MS, suppressedCount: 2, passedCount: MAX });
  });

  test('opens the next window of max events with the first event after the last one, which takes the count of those held back', () => {
    const windows = new Map();

    [0, 10, 20, 30, 40].forEach((now) => takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now, max: MAX }));

    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: WINDOW_MS + 5, max: MAX }), { isAllowed: true, suppressedCount: 2 });
    assert.deepEqual(windows.get('a'), { until: 2 * WINDOW_MS + 5, suppressedCount: 0, passedCount: 1 });
    assert.equal(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: WINDOW_MS + 6, max: MAX }).isAllowed, true);
  });

  test('takes one event a window when no max is given', () => {
    const windows = new Map();

    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 });

    assert.deepEqual(windows.get('a'), { until: WINDOW_MS, suppressedCount: 0, passedCount: 1 });
    assert.equal(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 10, max: undefined }).isAllowed, false);
  });

  test('requires a map, a window of whole milliseconds above zero, the time now and a whole max above zero', () => {
    assert.throws(() => takeWindowSlot({}, 'a', { windowMs: WINDOW_MS, now: 0 }), { name: 'TypeError' });
    [0, -1, 1.5, '1s'].forEach((windowMs) => {
      assert.throws(() => takeWindowSlot(new Map(), 'a', { windowMs, now: 0 }), { name: 'TypeError' }, String(windowMs));
    });
    assert.throws(() => takeWindowSlot(new Map(), 'a', { windowMs: WINDOW_MS, now: Number.NaN }), { name: 'TypeError' });
    [0, -1, 1.5, '2', null].forEach((max) => {
      assert.throws(() => takeWindowSlot(new Map(), 'a', { windowMs: WINDOW_MS, now: 0, max }), { name: 'TypeError' }, String(max));
    });
  });
});

describe('addWindowCount', () => {
  test('counts into a live window without changing its end', () => {
    const windows = new Map();

    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 });
    addWindowCount(windows, 'a', 3);

    assert.deepEqual(windows.get('a'), { until: WINDOW_MS, suppressedCount: 3, passedCount: 1 });
    assert.equal(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 10 }).isAllowed, false);
  });

  test('keeps the events that have passed a window: a count opens no slot in it', () => {
    const windows = new Map();

    [0, 10, 20].forEach((now) => takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now, max: MAX }));
    addWindowCount(windows, 'a', 3);

    assert.deepEqual(windows.get('a'), { until: WINDOW_MS, suppressedCount: 3, passedCount: MAX });
    assert.equal(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 30, max: MAX }).isAllowed, false);
    assert.equal(windows.get('a').suppressedCount, 4);
  });

  test('gives the count to the next event of a live window that passes', () => {
    const windows = new Map();

    takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0, max: MAX });
    addWindowCount(windows, 'a', 3);

    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 10, max: MAX }), { isAllowed: true, suppressedCount: 3 });
    assert.deepEqual(windows.get('a'), { until: WINDOW_MS, suppressedCount: 0, passedCount: 2 });
  });

  test('gives a key without a window a count that the next event to pass takes', () => {
    const windows = new Map();

    addWindowCount(windows, 'a', 4);

    assert.deepEqual(windows.get('a'), { until: 0, suppressedCount: 4, passedCount: 0 });
    assert.deepEqual(takeWindowSlot(windows, 'a', { windowMs: WINDOW_MS, now: 0 }), { isAllowed: true, suppressedCount: 4 });
  });

  test('requires a map and a count above zero', () => {
    assert.throws(() => addWindowCount([], 'a', 1), { name: 'TypeError' });
    [0, -1, 1.5].forEach((count) => {
      assert.throws(() => addWindowCount(new Map(), 'a', count), { name: 'TypeError' }, String(count));
    });
  });
});
