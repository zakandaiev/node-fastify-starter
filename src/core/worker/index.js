import { retryPendingCacheBumps } from '#core/cache/index.js';
import { runInContext } from '#core/context/index.js';
import { createNotificationDrain } from '#core/notification/drain.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { checkStuckOutbox, WAKE_CHANNEL } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { createTaskDrain } from '#core/task/drain.js';
import { mapSeries } from '#utils/async.js';
import { assertDurations, convertStringToMs, isPositiveDuration } from '#utils/date.js';
import {
  isNonEmptyArray,
  isNumberInRange,
  isObject,
  isPositiveInteger,
} from '#utils/type.js';

const WORKER_DURATION_KEYS = Object.freeze(['pollInterval', 'lease', 'clockSkew', 'stuckAfter', 'stuckCheckInterval', 'cacheRetryInterval']);
const NOTIFICATION_DURATION_KEYS = Object.freeze(['channelTimeout']);
const COUNT_KEYS = Object.freeze(['batchSize', 'maxAttempts']);

const BACKOFF_SPREAD_MIN = 0;
const BACKOFF_SPREAD_LIMIT = 1;

// The queues in the order of a round: a notification is what a user waits for.
const QUEUES = Object.freeze([
  Object.freeze({ queue: OUTBOX_QUEUE.NOTIFICATIONS, createDrain: createNotificationDrain }),
  Object.freeze({ queue: OUTBOX_QUEUE.TASKS, createDrain: createTaskDrain }),
]);

const DRAINED_MESSAGE = 'Outbox rows processed';
const DRAIN_FAILED_MESSAGE = 'A drain of the worker failed: the next wake or poll tries again';
const STUCK_CHECK_FAILED_MESSAGE = 'The outbox could not be checked for stuck rows: the next check tries again';
const CACHE_RETRY_FAILED_MESSAGE = 'The failed bumps of the cache could not be retried: the next retry tries again';

// For the entrypoint as well, before it connects: a setting nobody can read must stop the worker at its start.
export function assertWorkerConfig(config) {
  if (!isObject(config?.worker) || !isObject(config?.notification)) {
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

  if (!isNumberInRange(worker.backoffSpread, BACKOFF_SPREAD_MIN, BACKOFF_SPREAD_LIMIT) || worker.backoffSpread === BACKOFF_SPREAD_LIMIT) {
    throw new TypeError('config.worker requires backoffSpread to be at least 0 and below 1');
  }

  if (convertStringToMs(worker.clockSkew) >= convertStringToMs(worker.backoff[0])) {
    throw new TypeError('config.worker requires clockSkew to be shorter than the first step of backoff');
  }

  if (convertStringToMs(notification.channelTimeout) >= readLastRowLeaseMs(convertStringToMs(worker.lease))) {
    throw new TypeError('config.worker requires lease to leave the row a drain takes up last more than config.notification.channelTimeout');
  }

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

// Armed again once the job is done: a slow one never runs beside itself.
function scheduleJob(state, job) {
  if (state.isStopped) {
    return false;
  }

  job.timer = setTimeout(() => runJob(state, job), job.intervalMs);
  job.timer.unref();

  return true;
}

async function runJob(state, job) {
  job.timer = null;
  job.work = runQuietly(state, job.run, job.message);
  await job.work;
  job.work = null;

  return scheduleJob(state, job);
}

function createJobs(context) {
  const { worker } = context.config;

  return [
    {
      intervalMs: convertStringToMs(worker.stuckCheckInterval),
      run: () => Promise.all(QUEUES.map(({ queue }) => checkStuckOutbox(queue))),
      message: STUCK_CHECK_FAILED_MESSAGE,
      timer: null,
      work: null,
    },
    {
      intervalMs: convertStringToMs(worker.cacheRetryInterval),
      run: () => retryPendingCacheBumps(context.cacheRedis),
      message: CACHE_RETRY_FAILED_MESSAGE,
      timer: null,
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
  state.jobs.forEach((job) => clearTimeout(job.timer));
  state.unsubscribe?.();
  await Promise.all([state.round, ...state.jobs.map((job) => job.work)]);

  // A pass with the signal aborted only records what was done and not recorded: this process alone knows it. In the
  // context of the worker, since a signal calls the stop outside it.
  await runInContext(state.context, () => mapSeries(state.drains, (entry) => runDrain(state, entry)));

  return true;
}

function stop(state) {
  state.stopping ??= stopOnce(state);

  return state.stopping;
}

function start(context) {
  const state = {
    context,
    drains: QUEUES.map(({ queue, createDrain }) => ({ queue, drain: createDrain() })),
    controller: new AbortController(),
    pollMs: convertStringToMs(context.config.worker.pollInterval),
    pollTimer: null,
    round: null,
    isRunAgain: false,
    jobs: createJobs(context),
    unsubscribe: null,
    isStopped: false,
    stopping: null,
  };

  // A wake is lost while Redis is down: the poll picks its rows up.
  state.unsubscribe = context.redis
    ? context.redis.subscribe(WAKE_CHANNEL, () => startRound(state))
    : null;
  state.jobs.forEach((job) => scheduleJob(state, job));
  startRound(state);

  return Object.freeze({ stop: () => stop(state) });
}

// The loop of the outbox: a round of the drains at the start, on every wake and after each poll interval, and the
// timers of the stuck rows and of the failed bumps of the cache. Everything runs in the context it is given.
export function startWorker(context) {
  if (!isObject(context) || !isObject(context.config) || !context.db) {
    throw new TypeError('startWorker(context) requires the context of the worker, with its database');
  }

  assertWorkerConfig(context.config);

  return runInContext(context, () => start(context));
}
