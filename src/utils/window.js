import { isNumber, isPositiveInteger } from '#utils/type.js';

function assertWindows(windows, signature) {
  if (!(windows instanceof Map)) {
    throw new TypeError(`${signature} requires a Map of windows`);
  }
}

// A fixed window for each key: the first max events of a window pass, and the rest of it is counted. An event that
// passes takes the count of those held back since the last one that passed. The caller owns the map, its keys and its
// clock.
export function takeWindowSlot(windows, key, { windowMs, now, max = 1 } = {}) {
  assertWindows(windows, 'takeWindowSlot(windows, key, { windowMs, now, max })');

  if (!isPositiveInteger(windowMs) || !isNumber(now) || !isPositiveInteger(max)) {
    throw new TypeError('takeWindowSlot(windows, key, { windowMs, now, max }) requires a window of whole milliseconds above zero, the time now and a whole max above zero');
  }

  const entry = windows.get(key);
  const isOpen = entry !== undefined && now < entry.until;

  if (isOpen && entry.passedCount >= max) {
    entry.suppressedCount += 1;

    return { isAllowed: false, suppressedCount: 0 };
  }

  const nextEntry = isOpen
    ? { until: entry.until, suppressedCount: 0, passedCount: entry.passedCount + 1 }
    : { until: now + windowMs, suppressedCount: 0, passedCount: 1 };

  windows.set(key, nextEntry);

  return { isAllowed: true, suppressedCount: entry?.suppressedCount ?? 0 };
}

// Counts into a window without opening it: the next event that passes takes the count with its own.
export function addWindowCount(windows, key, count) {
  assertWindows(windows, 'addWindowCount(windows, key, count)');

  if (!isPositiveInteger(count)) {
    throw new TypeError('addWindowCount(windows, key, count) requires a count above zero');
  }

  const entry = windows.get(key);

  windows.set(key, {
    until: entry?.until ?? 0,
    suppressedCount: (entry?.suppressedCount ?? 0) + count,
    passedCount: entry?.passedCount ?? 0,
  });

  return true;
}
