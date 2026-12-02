import { randomInt } from '#utils/random.js';
import {
  isArray,
  isFunction,
  isNonNegativeInteger,
  isNumber,
  isNumberInRange,
  isPositiveInteger,
} from '#utils/type.js';

// setTimeout() turns a longer delay into 1 ms.
const TIMER_MAX_MS = 2 ** 31 - 1;

const TIMEOUT_ERROR_NAME = 'TimeoutError';
const REJECTED = 'rejected';

const RETRY_FIRST_ATTEMPT = 1;
const RETRY_RETRIES = 3;
const RETRY_MIN_DELAY_MS = 100;
const RETRY_MAX_DELAY_MS = 5000;
const RETRY_FACTOR = 2;

const BATCHES_SIGNATURE = 'runBatches(runBatch, options)';

export function isTimeoutError(error) {
  return error?.name === TIMEOUT_ERROR_NAME;
}

function isTimerDelay(ms) {
  return isNumberInRange(ms, 0, TIMER_MAX_MS);
}

function assertFunction(fn, name) {
  if (!isFunction(fn)) {
    throw new TypeError(`${name} requires a function`);
  }
}

export function assertSignal(signal, signature) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError(`${signature} requires signal to be an AbortSignal`);
  }

  return true;
}

// The error a deadline aborts with: isTimeoutError() tells it from an abort of a caller, and so does the http client.
// Its stack starts at the caller: V8 keeps ten frames, and the two that build it would push out who set the deadline.
export function createTimeoutError(message) {
  const error = new DOMException(message, TIMEOUT_ERROR_NAME);

  Error.captureStackTrace(error, createTimeoutError);

  return error;
}

export async function sleep(ms, { signal } = {}) {
  if (!isTimerDelay(ms)) {
    throw new RangeError(`sleep(ms) requires a number of milliseconds from 0 to ${TIMER_MAX_MS}`);
  }

  assertSignal(signal, 'sleep(ms, options)');
  signal?.throwIfAborted();

  const { promise, resolve, reject } = Promise.withResolvers();

  function onAbort() {
    reject(signal.reason);
  }

  const timer = setTimeout(resolve, ms);

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// isUnref is for a deadline over work that keeps the process up by itself: one that has lost its work ends nothing.
export async function withTimeout(fn, ms, { signal, isUnref = false } = {}) {
  assertFunction(fn, 'withTimeout(fn, ms)');

  if (!isTimerDelay(ms) || ms === 0) {
    throw new RangeError(`withTimeout(fn, ms) requires a number of milliseconds above 0 and up to ${TIMER_MAX_MS}`);
  }

  assertSignal(signal, 'withTimeout(fn, ms, options)');
  signal?.throwIfAborted();

  // Created here, not in the timer callback: the stack then shows who called withTimeout().
  const timeoutError = createTimeoutError(`The operation timed out after ${ms} ms`);
  const controller = new AbortController();
  const { promise: whenAborted, reject } = Promise.withResolvers();

  function abort(reason) {
    controller.abort(reason);
    reject(controller.signal.reason);
  }

  function onAbort() {
    abort(signal.reason);
  }

  const timer = setTimeout(abort, ms, timeoutError);

  if (isUnref) {
    timer.unref();
  }

  signal?.addEventListener('abort', onAbort, { once: true });

  // The signal is not aborted once fn has settled: that would cut off a result that still streams, such as a fetch body.
  try {
    return await Promise.race([Promise.try(fn, controller.signal), whenAborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function assertRetryOptions(options) {
  if (!isNonNegativeInteger(options.retries)) {
    throw new RangeError('retry(fn, options) requires retries to be a non-negative integer');
  }

  if (!isTimerDelay(options.minDelayMs) || !isTimerDelay(options.maxDelayMs)) {
    throw new RangeError(`retry(fn, options) requires minDelayMs and maxDelayMs from 0 to ${TIMER_MAX_MS}`);
  }

  if (!isNumber(options.factor) || options.factor < 1) {
    throw new RangeError('retry(fn, options) requires a factor of at least 1');
  }

  if (options.shouldRetry !== undefined && !isFunction(options.shouldRetry)) {
    throw new TypeError('retry(fn, options) requires shouldRetry to be a function');
  }

  assertSignal(options.signal, 'retry(fn, options)');
}

// The power is clamped to a finite number: at a high attempt it is Infinity, and 0 * Infinity would make the ceiling NaN.
function backoffCeiling(attempt, { minDelayMs, maxDelayMs, factor }) {
  const growth = Math.min(factor ** (attempt - 1), Number.MAX_VALUE);

  return Math.floor(Math.min(maxDelayMs, minDelayMs * growth));
}

async function waitBeforeRetry(error, attempt, options) {
  const { retries, signal, shouldRetry } = options;

  if (attempt > retries || (shouldRetry && !(await shouldRetry(error, attempt)))) {
    throw error;
  }

  await sleep(randomInt(0, backoffCeiling(attempt, options)), { signal });
}

async function runAttempt(fn, attempt, options) {
  options.signal?.throwIfAborted();

  try {
    return await fn(attempt);
  } catch (error) {
    await waitBeforeRetry(error, attempt, options);
  }

  return runAttempt(fn, attempt + 1, options);
}

export async function retry(fn, {
  retries = RETRY_RETRIES,
  minDelayMs = RETRY_MIN_DELAY_MS,
  maxDelayMs = RETRY_MAX_DELAY_MS,
  factor = RETRY_FACTOR,
  signal,
  shouldRetry,
} = {}) {
  const options = {
    retries, minDelayMs, maxDelayMs, factor, signal, shouldRetry,
  };

  assertFunction(fn, 'retry(fn, options)');
  assertRetryOptions(options);

  return runAttempt(fn, RETRY_FIRST_ATTEMPT, options);
}

async function mapFrom(items, fn, index, results) {
  if (index === items.length) {
    return results;
  }

  results.push(await fn(items[index], index));

  return mapFrom(items, fn, index + 1, results);
}

// Every promise settles first: a failure leaves none of the others running unheld. The first failure in the order of the
// list is what rejects; otherwise the values, in that order.
export async function settleAll(promises) {
  if (!isArray(promises)) {
    throw new TypeError('settleAll(promises) requires a list of promises or values');
  }

  const outcomes = await Promise.allSettled(promises);
  const failed = outcomes.find((outcome) => outcome.status === REJECTED);

  if (failed) {
    throw failed.reason;
  }

  return outcomes.map((outcome) => outcome.value);
}

// One item at a time, in the order of the list: the first failure ends the series, and fn is not called
// for what follows it.
export async function mapSeries(items, fn) {
  if (!isArray(items)) {
    throw new TypeError('mapSeries(items, fn) requires an array');
  }

  assertFunction(fn, 'mapSeries(items, fn)');

  return mapFrom([...items], fn, 0, []);
}

async function runBatchFrom(runBatch, options, progress) {
  const { batchSize, maxBatches, signal } = options;

  if (signal?.aborted) {
    return { ...progress, isCapped: true };
  }

  const done = await runBatch({ limit: batchSize, batch: progress.batches });

  if (!isNonNegativeInteger(done) || done > batchSize) {
    throw new TypeError(`${BATCHES_SIGNATURE} requires a batch to resolve with what it did: an integer from 0 to ${batchSize}`);
  }

  const next = { count: progress.count + done, batches: progress.batches + 1 };

  if (done < batchSize) {
    return { ...next, isCapped: false };
  }

  return next.batches === maxBatches
    ? { ...next, isCapped: true }
    : runBatchFrom(runBatch, options, next);
}

// A batch that comes back short ends the work. The signal is read before each batch only: one under way ends and counts.
export async function runBatches(runBatch, { batchSize, maxBatches, signal } = {}) {
  assertFunction(runBatch, BATCHES_SIGNATURE);

  if (!isPositiveInteger(batchSize) || !isPositiveInteger(maxBatches)) {
    throw new TypeError(`${BATCHES_SIGNATURE} requires batchSize and maxBatches to be positive integers`);
  }

  assertSignal(signal, BATCHES_SIGNATURE);

  return runBatchFrom(runBatch, { batchSize, maxBatches, signal }, { count: 0, batches: 0 });
}

// A linked list, not an array: shift() on a long array takes time proportional to its length.
function createQueue() {
  let head = null;
  let tail = null;
  let size = 0;

  function push(item) {
    const node = { item, next: null };

    if (tail) {
      tail.next = node;
    } else {
      head = node;
    }

    tail = node;
    size += 1;
  }

  function shift() {
    const node = head;

    if (!node) {
      return null;
    }

    head = node.next;
    size -= 1;

    if (!head) {
      tail = null;
    }

    return node.item;
  }

  function getSize() {
    return size;
  }

  return { push, shift, getSize };
}

export function pLimit(concurrency) {
  if (!isPositiveInteger(concurrency)) {
    throw new RangeError('pLimit(concurrency) requires a positive integer');
  }

  const waiting = createQueue();
  let activeCount = 0;

  // The slot is counted here, at the grant, not when the call resumes a tick later: a call made in between
  // would otherwise see the slot as free and run above the limit.
  function grant() {
    if (activeCount < concurrency && waiting.getSize()) {
      const start = waiting.shift();

      activeCount += 1;
      start();
    }
  }

  function release() {
    activeCount -= 1;
    grant();
  }

  async function limit(fn) {
    assertFunction(fn, 'limit(fn)');

    await new Promise((resolve) => {
      waiting.push(resolve);
      grant();
    });

    try {
      return await fn();
    } finally {
      release();
    }
  }

  return Object.defineProperties(limit, {
    activeCount: { get: () => activeCount },
    pendingCount: { get: waiting.getSize },
  });
}

export function singleFlight() {
  const flights = new Map();

  // Promise.try(), not a bare call: a synchronous throw would run the finally before run() has stored the flight,
  // and the key would then hold that rejected promise for good.
  async function fly(key, fn, callers) {
    try {
      return await Promise.try(fn, callers);
    } finally {
      flights.delete(key);
    }
  }

  // fn is given the list of those who wait for it, in the order they came: a caller may join until it has settled.
  function run(key, fn, caller) {
    if (key === undefined || key === null || !isFunction(fn)) {
      return Promise.reject(new TypeError('run(key, fn, caller) requires a key and a function'));
    }

    const flight = flights.get(key);

    if (flight) {
      flight.callers.push(caller);

      return flight.settling;
    }

    const callers = [caller];
    const settling = fly(key, fn, callers);

    flights.set(key, { callers, settling });

    return settling;
  }

  return run;
}

// What a wait races against to end early, as a stream that closes. Each race waits on a promise of its own, dropped
// once the race settles: a race against one long-lived promise would leave a reaction on it for every wait until the
// end. The promise raced stays handled after the end too, so a late rejection of it stops nothing.
export function createEndGate(endValue) {
  const waiters = new Set();
  let isEnded = false;

  async function race(promise) {
    const waiter = Promise.withResolvers();

    if (isEnded) {
      waiter.resolve(endValue);
    } else {
      waiters.add(waiter.resolve);
    }

    // The waiter first: after the end it wins over a promise that has settled already.
    try {
      return await Promise.race([waiter.promise, promise]);
    } finally {
      waiters.delete(waiter.resolve);
    }
  }

  function end() {
    isEnded = true;
    waiters.forEach((resolve) => resolve(endValue));
    waiters.clear();

    return true;
  }

  return Object.freeze({
    race,
    end,
    isEnded: () => isEnded,
    countWaiters: () => waiters.size,
  });
}
