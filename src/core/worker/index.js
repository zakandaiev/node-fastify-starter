import { retryPendingCacheBumps } from '#core/cache/index.js';
import { runInContext } from '#core/context/index.js';
import { createNotificationDrain } from '#core/notification/drain.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { WAKE_CHANNEL } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { assertTaskHandlers, createTaskDrain, TASK_HANDLERS } from '#core/task/drain.js';
import { mapSeries } from '#utils/async.js';
import { assertDurations, convertStringToMs, isPositiveDuration } from '#utils/date.js';
import { isSpreadRatio } from '#utils/random.js';
import { isNonEmptyArray, isObject, isPositiveInteger } from '#utils/type.js';

const WORKER_DURATION_KEYS = Object.freeze(['pollInterval', 'lease', 'clockSkew', 'stuckAfter', 'cacheRetryInterval', 'stopTimeout']);
const NOTIFICATION_DURATION_KEYS = Object.freeze(['channelTimeout']);
const COUNT_KEYS = Object.freeze(['batchSize', 'maxAttempts']);

// The queues in the order of a round: a notification is what a user waits for.
const QUEUES = Object.freeze([
  Object.freeze({ queue: OUTBOX_QUEUE.NOTIFICATIONS, createDrain: () => createNotificationDrain() }),
  Object.freeze({ queue: OUTBOX_QUEUE.TASKS, createDrain: ({ taskHandlers }) => createTaskDrain({ handlers: taskHandlers }) }),
]);

const DRAINED_MESSAGE = 'Outbox rows processed';
const DRAIN_FAILED_MESSAGE = 'A drain of the worker failed: the next wake or poll tries again';
const CACHE_RETRY_FAILED_MESSAGE = 'The failed bumps of the cache could not be retried: the next retry tries again';

// For the entrypoint as well, before it connects: a setting nobody can read, or a task type without its handler, must
// stop the worker at its start.
export function assertWorkerConfig(config, { taskHandlers = TASK_HANDLERS } = {}) {
  if (!isObject(config?.worker) || !isObject(config?.notification) || !isObject(config?.db)) {
    throw new TypeError('assertWorkerConfig(config) requires the result of createConfig()');
  }

  const { worker, notification } = config;

  assertDurations(worker, WORKER_DURATION_KEYS, 'config.worker');
  assertDurations(notification, NOTIFICATION_DURATION_KEYS, 'config.notification');

  if (!COUNT_KEYS.every((key) => isPositiveInteger(worker[key]))) {
    throw new TypeError(`config.worker requires ${COUNT_KEYS.join(', ')} to be positive integers`);
  }

  if (!isNonEmptyArray(worker.backoff) || !worker.backoff.every((step) => isPositiveDuration(step))) {
    throw new TypeError('config.worker requires backoff to be a non-empty list of durations above zero');
  }

  if (!isSpreadRatio(worker.backoffSpread)) {
    throw new TypeError('config.worker requires backoffSpread to be at least 0 and below 1');
  }

  if (convertStringToMs(worker.clockSkew) >= convertStringToMs(worker.backoff[0])) {
    throw new TypeError('config.worker requires clockSkew to be shorter than the first step of backoff');
  }

  if (convertStringToMs(notification.channelTimeout) >= readLastRowLeaseMs(convertStringToMs(worker.lease))) {
    throw new TypeError('config.worker requires lease to leave the row a drain takes up last more than config.notification.channelTimeout');
  }

  if (convertStringToMs(worker.stopTimeout) <= convertStringToMs(config.db.transactionTimeout)) {
    throw new TypeError('config.worker requires stopTimeout to be longer than config.db.transactionTimeout: a batch under way must end before the database closes under it');
  }

  assertTaskHandlers(taskHandlers, 'assertWorkerConfig(config, { taskHandlers })');

  return true;
}

async function runQuietly(state, fn, message) {
  try {
    await fn();
  } catch (err) {
    state.context.log.error({ err }, message);
  }

  return true;
}

function logDrained(state, queue, counts) {
  if (!counts.recoveredCount && !counts.processedCount && !counts.releasedCount) {
    return false;
  }

  state.context.log.info({ outbox: { table: queue.table, ...counts } }, DRAINED_MESSAGE);

  return true;
}

async function runDrain(state, { queue, drain }) {
  try {
    const { isFull, ...counts } = await drain.drain({ signal: state.controller.signal });

    logDrained(state, queue, counts);

    return isFull;
  } catch (err) {
    state.context.log.error({ err, outbox: { table: queue.table } }, DRAIN_FAILED_MESSAGE);

    return false;
  }
}

// One round at a time, so a drain never runs beside itself. A wake that comes during a round gives one more round:
// rows committed after the claim of this one would wait for the poll otherwise. Each round is a promise of its own,
// not a link of a chain that grows for as long as wakes keep coming.
function startRound(state) {
  if (state.isStopped) {
    return false;
  }

  if (state.round) {
    state.isRunAgain = true;

    return false;
  }

  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.isRunAgain = false;
  state.round = runRound(state);

  return true;
}

// The poll timer is not unref'd: between two rounds it is what keeps the worker up.
function finishRound(state) {
  if (state.isStopped) {
    return false;
  }

  if (state.isRunAgain) {
    return startRound(state);
  }

  state.pollTimer = setTimeout(() => startRound(state), state.pollMs);

  return true;
}

// A drain takes one claim: a claim that came back full gives one more round at once, so the rest of its queue goes
// after the other queue has had its turn, not after the poll.
async function runRound(state) {
  const fullness = await mapSeries(state.drains, (entry) => runDrain(state, entry));

  state.round = null;

  if (fullness.includes(true)) {
    state.isRunAgain = true;
  }

  return finishRound(state);
}

// Armed again once its work is done: a slow one never runs beside itself.
function armTimer(state, timer) {
  if (state.isStopped) {
    return false;
  }

  timer.handle = setTimeout(() => runTimer(state, timer), timer.intervalMs);
  timer.handle.unref();

  return true;
}

async function runTimer(state, timer) {
  timer.handle = null;
  timer.work = runQuietly(state, timer.run, timer.message);
  await timer.work;
  timer.work = null;

  return armTimer(state, timer);
}

// A timer is for what only this process knows: the marks of the failed bumps live in its memory. Work on the database
// goes to the jobs of config.schedule, each slot of which runs once whatever the number of workers.
function createTimers(context) {
  return [
    {
      intervalMs: convertStringToMs(context.config.worker.cacheRetryInterval),
      run: () => retryPendingCacheBumps(context.cacheRedis),
      message: CACHE_RETRY_FAILED_MESSAGE,
      handle: null,
      work: null,
    },
  ];
}

// The rows of a claim that were not tried yet go back at once, not when the lease ends: the drain sees the abort before
// its next row. What is under way ends first, so nothing starts alerts once the clients close behind the stop.
async function stopOnce(state) {
  state.isStopped = true;
  state.controller.abort();
  clearTimeout(state.pollTimer);
  state.timers.forEach((timer) => clearTimeout(timer.handle));
  state.unsubscribe?.();
  await Promise.all([state.round, ...state.timers.map((timer) => timer.work)]);

  // A pass with the signal aborted only records what was done and not recorded: this process alone knows it. In the
  // context of the worker, since a signal calls the stop outside it.
  await runInContext(state.context, () => mapSeries(state.drains, (entry) => runDrain(state, entry)));

  return true;
}

function stop(state) {
  state.stopping ??= stopOnce(state);

  return state.stopping;
}

function start(context, options) {
  const state = {
    context,
    drains: QUEUES.map(({ queue, createDrain }) => ({ queue, drain: createDrain(options) })),
    controller: new AbortController(),
    pollMs: convertStringToMs(context.config.worker.pollInterval),
    pollTimer: null,
    round: null,
    isRunAgain: false,
    timers: createTimers(context),
    unsubscribe: null,
    isStopped: false,
    stopping: null,
  };

  // A wake is lost while Redis is down: the poll picks its rows up.
  state.unsubscribe = context.redis
    ? context.redis.subscribe(WAKE_CHANNEL, () => startRound(state))
    : null;
  state.timers.forEach((timer) => armTimer(state, timer));
  startRound(state);

  return Object.freeze({ stop: () => stop(state) });
}

// The loop of the outbox: a round of the drains at the start, on every wake and after each poll interval, and the timer
// of the failed bumps of the cache. Everything runs in the context it is given.
export function startWorker(context, { taskHandlers = TASK_HANDLERS } = {}) {
  if (!isObject(context) || !isObject(context.config) || !context.db) {
    throw new TypeError('startWorker(context, { taskHandlers }) requires the context of the worker, with its database');
  }

  assertWorkerConfig(context.config, { taskHandlers });

  return runInContext(context, () => start(context, { taskHandlers }));
}
