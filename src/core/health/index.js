import { runInContext } from '#core/context/index.js';
import { findPendingMigrations } from '#core/db/migrator.js';
import { readInfoField, REDIS_FAILURE, runRedisSafely } from '#core/redis/index.js';
import { HEALTH_CHECK, HEALTH_CHECK_STATUS, HEALTH_STATUS } from '#enums/health.js';
import { withTimeout } from '#utils/async.js';
import { convertStringToMs, isPositiveDuration } from '#utils/date.js';
import {
  isArray,
  isBoolean,
  isFunction,
  isObject,
} from '#utils/type.js';

const CHECK_NAMES = Object.freeze(Object.values(HEALTH_CHECK));
const REGISTRY_SIGNATURE = 'createHealthRegistry(checks, { timeout, log })';

// What a probe is answered 200 with: a report without a critical check that fails, a check that is ready.
const PASSING_STATUSES = Object.freeze([HEALTH_STATUS.HEALTHY, HEALTH_STATUS.DEGRADED, HEALTH_CHECK_STATUS.READY]);

const FAILED_MESSAGE = 'Health check failed';
const PASSED_MESSAGE = 'Health check passed again';

const MEMORY_SECTION = 'memory';
const POLICY_FIELD = 'maxmemory_policy';
const NO_EVICTION_POLICY = 'noeviction';
const VOLATILE_POLICY_PREFIX = 'volatile-';

const MAIN_POLICY = Object.freeze({
  isFit: (policy) => policy === NO_EVICTION_POLICY,
  advice: 'it should be noeviction, since it holds the session marks, the limiter, the alert state, the idempotency keys and, without a cache Redis, the table versions',
});

// The table versions have no TTL and the entries have one: a volatile-* policy evicts the entries only.
const CACHE_POLICY = Object.freeze({
  isFit: (policy) => policy.startsWith(VOLATILE_POLICY_PREFIX),
  advice: 'it should be a volatile-* policy, since allkeys-* evicts the table versions and noeviction refuses the writes of the cache once it is full',
});

function assertCheck(check) {
  if (!isObject(check) || !CHECK_NAMES.includes(check.name) || !isBoolean(check.isCritical) || !isFunction(check.check)) {
    throw new TypeError(`${REGISTRY_SIGNATURE} requires each check to be { name, isCritical, check }: a name of HEALTH_CHECK (${CHECK_NAMES.join(', ')}), a boolean and a function`);
  }
}

function assertRegistryArguments(checks, { timeout, log }) {
  if (!isArray(checks)) {
    throw new TypeError(`${REGISTRY_SIGNATURE} requires a list of checks`);
  }

  checks.forEach((check) => assertCheck(check));

  if (new Set(checks.map((check) => check.name)).size !== checks.length) {
    throw new TypeError(`${REGISTRY_SIGNATURE} requires every check to have a name of its own`);
  }

  if (!isPositiveDuration(timeout) || !isFunction(log?.warn) || !isFunction(log?.info)) {
    throw new TypeError(`${REGISTRY_SIGNATURE} requires a timeout above zero, such as "2s", and a logger`);
  }
}

// Promise.try(), not a bare call: a check that throws at once would end its run before the run is stored.
async function settleCheck(entry, run, signal) {
  run.signal = signal;

  try {
    return await Promise.try(entry.check, { signal });
  } finally {
    entry.run = null;
  }
}

// The deadline aborts the signal of the run: what the check ends with after that is the answer to its abort.
async function readOutcome(state, entry, run) {
  try {
    await withTimeout((signal) => settleCheck(entry, run, signal), state.timeoutMs, { isUnref: true });

    return { status: HEALTH_CHECK_STATUS.READY, error: null };
  } catch (error) {
    return {
      status: run.signal?.aborted
        ? HEALTH_CHECK_STATUS.TIMEOUT
        : HEALTH_CHECK_STATUS.DOWN,
      error,
    };
  }
}

// One line when the state changes, none for a poll that finds it as it was: a check that fails is probed every few
// seconds. A first run that passes has nothing to tell.
function recordOutcome(state, entry, { status, error }) {
  const isReady = status === HEALTH_CHECK_STATUS.READY;
  const wasReady = entry.isReady;

  entry.isReady = isReady;

  if (isReady === wasReady || (isReady && wasReady === null)) {
    return false;
  }

  if (isReady) {
    state.log.info({ health: { check: entry.name, status } }, PASSED_MESSAGE);
  } else {
    state.log.warn({ err: error, health: { check: entry.name, status } }, FAILED_MESSAGE);
  }

  return true;
}

async function runOnce(state, entry, run) {
  const outcome = await readOutcome(state, entry, run);
  const result = Object.freeze({ status: outcome.status, latencyMs: Math.round(performance.now() - run.startedAt) });

  recordOutcome(state, entry, outcome);

  return result;
}

function startRun(state, entry) {
  const run = { startedAt: performance.now(), signal: null, result: null };

  run.result = runOnce(state, entry, run);

  return run;
}

// The run stays until its check has settled, past its deadline too: a check that ignores its signal is never run twice
// at once, and a caller that comes after the deadline gets the timeout at once.
function joinRun(state, entry) {
  entry.run ??= startRun(state, entry);

  return entry.run.result;
}

async function runCheck(state, name) {
  if (!state.entries.has(name)) {
    throw new TypeError(`runCheck(name) requires the name of a check of the registry: ${[...state.entries.keys()].join(', ')}`);
  }

  return joinRun(state, state.entries.get(name));
}

function readStatus(entries, results) {
  const failing = entries.filter((entry, index) => results[index].status !== HEALTH_CHECK_STATUS.READY);

  if (failing.some((entry) => entry.isCritical)) {
    return HEALTH_STATUS.UNHEALTHY;
  }

  return failing.length
    ? HEALTH_STATUS.DEGRADED
    : HEALTH_STATUS.HEALTHY;
}

async function runAll(state) {
  const entries = [...state.entries.values()];
  const results = await Promise.all(entries.map((entry) => joinRun(state, entry)));

  return {
    status: readStatus(entries, results),
    checks: Object.fromEntries(entries.map((entry, index) => [entry.name, results[index]])),
  };
}

// The result of a check is its status and its time, never the text of its failure: that goes to the log, since it may
// name the address of a service.
export function createHealthRegistry(checks, { timeout, log } = {}) {
  assertRegistryArguments(checks, { timeout, log });

  const state = {
    entries: new Map(checks.map(({ name, isCritical, check }) => [name, {
      name,
      isCritical,
      check,
      run: null,
      isReady: null,
    }])),
    timeoutMs: convertStringToMs(timeout),
    log,
  };

  return Object.freeze({
    names: Object.freeze([...state.entries.keys()]),
    has: (name) => state.entries.has(name),
    runCheck: (name) => runCheck(state, name),
    runAll: () => runAll(state),
  });
}

export function isHealthPassing(result) {
  return PASSING_STATUSES.includes(result?.status);
}

async function checkEvictionPolicy(redis, { policy, log }) {
  const info = await runRedisSafely(
    (client) => client.info(MEMORY_SECTION),
    `${redis.label} did not tell its eviction policy: it is not checked on this connection`,
    { redis },
  );
  const value = info === REDIS_FAILURE
    ? null
    : readInfoField(info, POLICY_FIELD);

  if (value === null || policy.isFit(value)) {
    return false;
  }

  log.warn({ redis: { address: redis.address, policy: value } }, `${redis.label} runs with the eviction policy ${value}: ${policy.advice}`);

  return true;
}

// Apart from PING, not in one pipeline with it: a Redis that refuses INFO to its user is still up.
async function checkRedis(redis, settings) {
  if (!redis.isReady()) {
    throw new Error(`${redis.label} is not ready`);
  }

  const answer = await runRedisSafely((client) => client.ping(), `${redis.label} did not answer the PING of its health check`, { redis });

  if (answer === REDIS_FAILURE) {
    throw new Error(`${redis.label} did not answer PING`);
  }

  if (!settings.connection.isPolicyRead) {
    settings.connection.isPolicyRead = true;
    await checkEvictionPolicy(redis, settings);
  }

  return true;
}

// The policy is read once for each connection: a client that comes back may be on another server, after a failover or
// a restart with another config.
function createRedisCheck(name, redis, { policy, log }) {
  const connection = { isPolicyRead: false };

  function forgetPolicy() {
    connection.isPolicyRead = false;

    return true;
  }

  redis.watchState({ onDown: forgetPolicy, onUp: forgetPolicy });

  return Object.freeze({
    name,
    isCritical: false,
    check: () => checkRedis(redis, { policy, log, connection }),
  });
}

// A migration of the build that the database lacks is down; one the database has and the build does not is a newer
// build's, which a rollback by the tag of an image leaves behind.
async function checkMigrations(context, signal) {
  const pending = await runInContext(context, () => findPendingMigrations({ signal }));

  if (pending.length) {
    throw new Error(`The database lacks migrations of this build, not applied or dirty: ${pending.join(', ')}`);
  }

  return true;
}

// The checks of the services of the app and of the worker. The cache Redis has its own only when it is not the main one.
export function listServiceChecks(context) {
  if (!isObject(context) || !context.db || !context.redis || !context.cacheRedis) {
    throw new TypeError('listServiceChecks(context) requires a context with its database and its clients of Redis');
  }

  const {
    db,
    redis,
    cacheRedis,
    log,
  } = context;

  return [
    Object.freeze({ name: HEALTH_CHECK.MARIADB, isCritical: true, check: ({ signal }) => db.ping({ signal }) }),
    createRedisCheck(HEALTH_CHECK.REDIS, redis, { policy: MAIN_POLICY, log }),
    ...(cacheRedis === redis
      ? []
      : [createRedisCheck(HEALTH_CHECK.CACHE_REDIS, cacheRedis, { policy: CACHE_POLICY, log })]),
    Object.freeze({ name: HEALTH_CHECK.MIGRATION, isCritical: true, check: ({ signal }) => checkMigrations(context, signal) }),
  ];
}

// By performance.now(), which the scheduler stamps the end of each tick with: a step of the wall clock neither hides a
// tick that hangs nor makes a fresh one stale. Until its first tick has ended, and after stop(), it is not running.
function checkScheduler(scheduler, staleAfterMs) {
  const state = scheduler?.readState() ?? null;

  if (!state?.isRunning) {
    throw new Error('The scheduler is not running: it has not started, its first tick has not ended, or it has stopped');
  }

  const sinceMs = performance.now() - state.lastTickPerfNow;

  if (sinceMs >= staleAfterMs) {
    throw new Error(`The last tick of the scheduler ended ${Math.round(sinceMs)} ms ago: a tick hangs`);
  }

  return true;
}

// readScheduler() gives the scheduler of the worker, or null before it has started.
export function createSchedulerCheck(readScheduler, scheduleConfig) {
  if (!isFunction(readScheduler) || !isPositiveDuration(scheduleConfig?.tickStaleAfter)) {
    throw new TypeError('createSchedulerCheck(readScheduler, scheduleConfig) requires a function that gives the scheduler or null, and config.schedule');
  }

  const staleAfterMs = convertStringToMs(scheduleConfig.tickStaleAfter);

  return Object.freeze({
    name: HEALTH_CHECK.SCHEDULER,
    isCritical: false,
    check: () => checkScheduler(readScheduler(), staleAfterMs),
  });
}
