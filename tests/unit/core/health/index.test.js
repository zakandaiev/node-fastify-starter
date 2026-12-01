import { createContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import {
  createHealthRegistry,
  createSchedulerCheck,
  isHealthPassing,
  listServiceChecks,
} from '#core/health/index.js';
import { createLogger } from '#core/logger/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { HEALTH_CHECK, HEALTH_CHECK_STATUS, HEALTH_STATUS } from '#enums/health.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import {
  createFakeRedis,
  FAST_RECONNECT,
  REDIS_DOWN_ENV,
  toRespBulk,
  toRespError,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';

const { READY, DOWN, TIMEOUT } = HEALTH_CHECK_STATUS;

const FAILED_MESSAGE = 'Health check failed';
const PASSED_MESSAGE = 'Health check passed again';

const SHORT_TIMEOUT = '0.3s';
const SHORT_TIMEOUT_MS = 300;

// No run of these tests comes near it.
const PATIENT_TIMEOUT = '10s';

const SLOW_MS = 60;

// An answer that waited for nothing comes far below the short timeout; a timer of a loaded machine comes this late.
const AT_ONCE_MS = 100;
const TIMER_SLACK_MS = 400;

// What a check of a real service waits on, a socket, keeps the process up: a check of the tests keeps it up by a timer.
const KEEP_ALIVE_MS = 1000;

// The text of a failure as a driver gives it: an address the answer of a probe must never carry.
const FAILURE_TEXT = 'connect ECONNREFUSED 10.0.0.5:3306';

const MEMORY_SECTION = 'memory';

function openLog() {
  const sink = createLogSink();
  const config = createTestConfig({ logger: { level: 'info', stream: sink.stream } });

  return { sink, config, log: createLogger(config.logger) };
}

function openRegistry(checks, { timeout = PATIENT_TIMEOUT } = {}) {
  const { sink, log } = openLog();

  return { registry: createHealthRegistry(checks, { timeout, log }), sink };
}

function toCheck(name, check, { isCritical = false } = {}) {
  return { name, isCritical, check };
}

// A check whose every run waits until the test ends it: pass() and fail(error) end the last one. It keeps the signal
// of each run, and every run left is passed after the test.
function createDeferredCheck(t, name, { isCritical = false } = {}) {
  const runs = [];

  function check({ signal }) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const keepAlive = setInterval(() => {}, KEEP_ALIVE_MS);

    function end(settle, value) {
      clearInterval(keepAlive);
      settle(value);

      return true;
    }

    runs.push({ signal, pass: () => end(resolve, true), fail: (error) => end(reject, error) });

    return promise;
  }

  t.after(() => runs.forEach((run) => run.pass()));

  return {
    entry: toCheck(name, check, { isCritical }),
    runs,
    pass: () => runs.at(-1).pass(),
    fail: (error) => runs.at(-1).fail(error),
  };
}

// A check that fails while "error" holds an error, and passes otherwise.
function createSwitchedCheck(name, { isCritical = false } = {}) {
  const state = { error: null };

  return {
    entry: toCheck(name, async () => {
      if (state.error) {
        throw state.error;
      }

      return true;
    }, { isCritical }),
    state,
  };
}

function assertResult(result, status) {
  assert.deepEqual(Object.keys(result), ['status', 'latencyMs']);
  assert.equal(result.status, status);
  assert.ok(Number.isInteger(result.latencyMs) && result.latencyMs >= 0, `latencyMs ${result.latencyMs}`);
}

describe('createHealthRegistry: arguments', () => {
  test('requires checks named by HEALTH_CHECK, each with a boolean isCritical and a function, names of their own, a timeout above zero and a logger', () => {
    const { log } = openLog();
    const valid = toCheck(HEALTH_CHECK.MARIADB, () => true, { isCritical: true });
    const options = { timeout: PATIENT_TIMEOUT, log };
    const wrongChecks = [
      undefined,
      valid,
      [toCheck('database', () => true)],
      [{ ...valid, isCritical: 'yes' }],
      [{ ...valid, check: 'ping' }],
      [null],
      [valid, { ...valid, isCritical: false }],
    ];
    const wrongOptions = [undefined, { log }, { timeout: '0s', log }, { timeout: 'soon', log }, { timeout: PATIENT_TIMEOUT }, { timeout: PATIENT_TIMEOUT, log: {} }];

    wrongChecks.forEach((checks) => assert.throws(() => createHealthRegistry(checks, options), TypeError, JSON.stringify(checks)));
    wrongOptions.forEach((wrong) => assert.throws(() => createHealthRegistry([valid], wrong), TypeError, JSON.stringify(wrong)));
  });

  test('is frozen, names its checks in their order, tells which it has, and refuses to run one it has not', async () => {
    const { registry } = openRegistry([toCheck(HEALTH_CHECK.REDIS, () => true), toCheck(HEALTH_CHECK.MARIADB, () => true, { isCritical: true })]);

    assert.ok(Object.isFrozen(registry));
    assert.ok(Object.isFrozen(registry.names));
    assert.deepEqual(registry.names, [HEALTH_CHECK.REDIS, HEALTH_CHECK.MARIADB]);
    assert.deepEqual([HEALTH_CHECK.MARIADB, HEALTH_CHECK.MIGRATION].map((name) => registry.has(name)), [true, false]);
    await assert.rejects(registry.runCheck(HEALTH_CHECK.MIGRATION), TypeError);
  });
});

describe('createHealthRegistry: a check', () => {
  test('that resolves is ready, one that rejects or throws at once is down, and each result is its status and a whole number of milliseconds, never the text of its failure', async () => {
    const { registry } = openRegistry([
      toCheck(HEALTH_CHECK.MARIADB, async () => true),
      toCheck(HEALTH_CHECK.REDIS, async () => {
        throw new Error(FAILURE_TEXT);
      }),
      toCheck(HEALTH_CHECK.MIGRATION, () => {
        throw new Error(FAILURE_TEXT);
      }),
    ]);
    const results = await Promise.all(registry.names.map((name) => registry.runCheck(name)));

    assertResult(results[0], READY);
    assertResult(results[1], DOWN);
    assertResult(results[2], DOWN);
    assert.equal(JSON.stringify(results).includes('ECONNREFUSED'), false);
  });

  test('measures from the start of its run to its end', async () => {
    const { registry } = openRegistry([toCheck(HEALTH_CHECK.MARIADB, () => sleep(SLOW_MS))]);
    const { result, durationMs } = await timeIt(() => registry.runCheck(HEALTH_CHECK.MARIADB));

    assertResult(result, READY);
    assert.ok(result.latencyMs >= SLOW_MS - 1 && result.latencyMs <= Math.ceil(durationMs), `latencyMs ${result.latencyMs}, the call ${durationMs} ms`);
  });

  test('that has not settled by the timeout times out then: its signal is aborted with a TimeoutError, and its latency is the timeout', async (t) => {
    const deferred = createDeferredCheck(t, HEALTH_CHECK.MARIADB);
    const { registry } = openRegistry([deferred.entry], { timeout: SHORT_TIMEOUT });
    const running = timeIt(() => registry.runCheck(HEALTH_CHECK.MARIADB));

    assert.equal(deferred.runs[0].signal.aborted, false);

    const { result, durationMs } = await running;

    assertResult(result, TIMEOUT);
    assert.ok(durationMs >= SHORT_TIMEOUT_MS - 1 && durationMs < SHORT_TIMEOUT_MS + TIMER_SLACK_MS, `${durationMs} ms`);
    assert.ok(result.latencyMs >= SHORT_TIMEOUT_MS - 1 && result.latencyMs < SHORT_TIMEOUT_MS + TIMER_SLACK_MS, `latencyMs ${result.latencyMs}`);
    assert.equal(deferred.runs[0].signal.aborted, true);
    assert.equal(deferred.runs[0].signal.reason.name, 'TimeoutError');
  });

  test('that answers its abort by rejecting has timed out, not failed', async () => {
    const { registry } = openRegistry([toCheck(HEALTH_CHECK.MARIADB, ({ signal }) => sleep(KEEP_ALIVE_MS, undefined, { signal }))], { timeout: SHORT_TIMEOUT });

    assertResult(await registry.runCheck(HEALTH_CHECK.MARIADB), TIMEOUT);
  });
});

describe('createHealthRegistry: one run of a check at a time', () => {
  test('callers at once share one run, runAll() among them, and the first caller after it has settled starts the next', async (t) => {
    const deferred = createDeferredCheck(t, HEALTH_CHECK.MARIADB, { isCritical: true });
    const { registry } = openRegistry([deferred.entry]);
    const callers = [registry.runCheck(HEALTH_CHECK.MARIADB), registry.runCheck(HEALTH_CHECK.MARIADB), registry.runAll()];

    assert.equal(deferred.runs.length, 1);
    deferred.pass();

    const [first, second, report] = await Promise.all(callers);

    assertResult(first, READY);
    assert.deepEqual(second, first);
    assert.deepEqual(report, { status: HEALTH_STATUS.HEALTHY, checks: { [HEALTH_CHECK.MARIADB]: first } });

    const next = registry.runCheck(HEALTH_CHECK.MARIADB);

    assert.equal(deferred.runs.length, 2);
    deferred.fail(new Error(FAILURE_TEXT));
    assertResult(await next, DOWN);
  });

  test('a check that ignores its signal and hangs is not run again: a caller after its timeout gets the timeout at once, and the run after it starts once it has settled', async (t) => {
    const deferred = createDeferredCheck(t, HEALTH_CHECK.MARIADB, { isCritical: true });
    const { registry } = openRegistry([deferred.entry], { timeout: SHORT_TIMEOUT });
    const first = await registry.runCheck(HEALTH_CHECK.MARIADB);
    const late = await timeIt(() => Promise.all([registry.runCheck(HEALTH_CHECK.MARIADB), registry.runAll()]));
    const [joined, report] = late.result;

    assertResult(first, TIMEOUT);
    assert.deepEqual(joined, first);
    assert.deepEqual(report, { status: HEALTH_STATUS.UNHEALTHY, checks: { [HEALTH_CHECK.MARIADB]: first } });
    assert.ok(late.durationMs < AT_ONCE_MS, `${late.durationMs} ms`);
    assert.equal(deferred.runs.length, 1);

    deferred.pass();
    await nextTurn();

    const next = registry.runCheck(HEALTH_CHECK.MARIADB);

    assert.equal(deferred.runs.length, 2);
    deferred.pass();
    assertResult(await next, READY);
  });
});

describe('createHealthRegistry: runAll()', () => {
  test('runs every check at once and gives each under its name, in the order of the registry', async (t) => {
    const database = createDeferredCheck(t, HEALTH_CHECK.MARIADB, { isCritical: true });
    const redis = createDeferredCheck(t, HEALTH_CHECK.REDIS);
    const { registry } = openRegistry([database.entry, redis.entry]);
    const running = registry.runAll();

    assert.deepEqual([database.runs.length, redis.runs.length], [1, 1]);
    redis.pass();
    database.pass();

    const report = await running;

    assert.equal(report.status, HEALTH_STATUS.HEALTHY);
    assert.deepEqual(Object.keys(report.checks), registry.names);
    Object.values(report.checks).forEach((result) => assertResult(result, READY));
  });

  test('is healthy when every check is ready, degraded when only checks that are not critical fail, and unhealthy when a critical one is down or times out', async (t) => {
    const database = createSwitchedCheck(HEALTH_CHECK.MARIADB, { isCritical: true });
    const redis = createSwitchedCheck(HEALTH_CHECK.REDIS);
    const migration = createDeferredCheck(t, HEALTH_CHECK.MIGRATION, { isCritical: true });
    const { registry } = openRegistry([database.entry, redis.entry, migration.entry], { timeout: SHORT_TIMEOUT });

    function readStatuses(report) {
      return [report.status, ...Object.values(report.checks).map((result) => result.status)];
    }

    async function runAllPassing() {
      const running = registry.runAll();

      migration.pass();

      return readStatuses(await running);
    }

    assert.deepEqual(await runAllPassing(), [HEALTH_STATUS.HEALTHY, READY, READY, READY]);

    redis.state.error = new Error(FAILURE_TEXT);
    assert.deepEqual(await runAllPassing(), [HEALTH_STATUS.DEGRADED, READY, DOWN, READY]);

    database.state.error = new Error(FAILURE_TEXT);
    assert.deepEqual(await runAllPassing(), [HEALTH_STATUS.UNHEALTHY, DOWN, DOWN, READY]);

    database.state.error = null;
    redis.state.error = null;
    assert.deepEqual(readStatuses(await registry.runAll()), [HEALTH_STATUS.UNHEALTHY, READY, READY, TIMEOUT]);
  });

  test('carries no text of a failure', async () => {
    const { registry } = openRegistry([toCheck(HEALTH_CHECK.MARIADB, async () => {
      throw new Error(FAILURE_TEXT);
    }, { isCritical: true })]);
    const report = await registry.runAll();

    assert.equal(report.status, HEALTH_STATUS.UNHEALTHY);
    assert.equal(JSON.stringify(report).includes('ECONNREFUSED'), false);
  });
});

describe('createHealthRegistry: the log', () => {
  test('says nothing of a check that passes from its first run on', async () => {
    const { registry, sink } = openRegistry([toCheck(HEALTH_CHECK.MARIADB, () => true)]);

    await registry.runCheck(HEALTH_CHECK.MARIADB);
    await registry.runAll();

    assert.deepEqual(sink.lines, []);
  });

  test('warns once with the error when a check stops being ready or fails its first run, says once when it passes again, and nothing while its state stays', async () => {
    const database = createSwitchedCheck(HEALTH_CHECK.MARIADB, { isCritical: true });
    const redis = createSwitchedCheck(HEALTH_CHECK.REDIS);
    const { registry, sink } = openRegistry([database.entry, redis.entry]);

    redis.state.error = new Error(FAILURE_TEXT);
    await registry.runAll();
    await registry.runAll();
    database.state.error = new Error('Pool is closed.');
    await registry.runAll();
    await registry.runCheck(HEALTH_CHECK.MARIADB);
    database.state.error = null;
    redis.state.error = null;
    await registry.runAll();
    await registry.runAll();

    assert.deepEqual(sink.lines.map((line) => [line.level, line.msg, line.health, line.err?.message]), [
      [LOG_LEVEL.WARN, FAILED_MESSAGE, { check: HEALTH_CHECK.REDIS, status: DOWN }, FAILURE_TEXT],
      [LOG_LEVEL.WARN, FAILED_MESSAGE, { check: HEALTH_CHECK.MARIADB, status: DOWN }, 'Pool is closed.'],
      [LOG_LEVEL.INFO, PASSED_MESSAGE, { check: HEALTH_CHECK.MARIADB, status: READY }, undefined],
      [LOG_LEVEL.INFO, PASSED_MESSAGE, { check: HEALTH_CHECK.REDIS, status: READY }, undefined],
    ]);
  });

  test('warns of a timeout with the error of the deadline, and not again when the check that kept timing out goes down', async (t) => {
    const deferred = createDeferredCheck(t, HEALTH_CHECK.MARIADB, { isCritical: true });
    const { registry, sink } = openRegistry([deferred.entry], { timeout: SHORT_TIMEOUT });

    await registry.runCheck(HEALTH_CHECK.MARIADB);
    deferred.fail(new Error(FAILURE_TEXT));
    await nextTurn();

    const next = registry.runCheck(HEALTH_CHECK.MARIADB);

    deferred.fail(new Error(FAILURE_TEXT));
    assertResult(await next, DOWN);

    const [line, ...rest] = findLogLines(sink, FAILED_MESSAGE);

    assert.deepEqual(line.health, { check: HEALTH_CHECK.MARIADB, status: TIMEOUT });
    assert.equal(line.err.name, 'TimeoutError');
    assert.deepEqual(rest, []);
  });
});

describe('isHealthPassing', () => {
  test('passes a report that is healthy or degraded and a check that is ready, and nothing else', () => {
    const passing = [HEALTH_STATUS.HEALTHY, HEALTH_STATUS.DEGRADED, READY].map((status) => isHealthPassing({ status }));
    const failing = [HEALTH_STATUS.UNHEALTHY, DOWN, TIMEOUT].map((status) => isHealthPassing({ status }));

    assert.deepEqual(passing, [true, true, true]);
    assert.deepEqual(failing, [false, false, false]);
    assert.equal(isHealthPassing(undefined), false);
  });
});

// The clients of a process, as the plugins and the worker make them, on the given env; connected when asked.
async function openClients(t, env, { isConnected = false } = {}) {
  const opened = openLog();
  const config = createTestConfig({ env, redis: FAST_RECONNECT, logger: opened.config.logger });
  const clients = createRedisClients(config.redis, { log: opened.log });

  t.after(() => Promise.all([clients.redis.close(), clients.cacheRedis.close()]));

  if (isConnected) {
    clients.redis.connect();
    clients.cacheRedis.connect();
    await Promise.all([waitUntilReady(clients.redis), waitUntilReady(clients.cacheRedis)]);
  }

  return { ...opened, config, ...clients };
}

function createServiceContext({
  config, log, redis, cacheRedis,
}, db) {
  return createContext({
    config,
    log,
    db,
    redis,
    cacheRedis,
  });
}

function openServiceRegistry(context, { timeout = PATIENT_TIMEOUT } = {}) {
  return createHealthRegistry(listServiceChecks(context), { timeout, log: context.log });
}

function toRedisEnv(port, prefix = 'APP_REDIS') {
  return { [`${prefix}_HOST`]: '127.0.0.1', [`${prefix}_PORT`]: String(port) };
}

function answerPolicy(policy) {
  return ([name, section]) => (name === 'info' && section === MEMORY_SECTION
    ? toRespBulk(`# Memory\r\nmaxmemory:0\r\nmaxmemory_policy:${policy}\r\n`)
    : null);
}

function countPolicyReads(fake) {
  return fake.commands.filter(([name, section]) => name === 'info' && section === MEMORY_SECTION).length;
}

const STANDING_DB = Object.freeze({ ping: async () => true });

describe('listServiceChecks', () => {
  test('requires a context with its database and its clients of Redis', async (t) => {
    const opened = await openClients(t, REDIS_DOWN_ENV);
    const wrong = [
      undefined,
      createContext({ config: opened.config, log: opened.log }),
      createServiceContext({ ...opened, redis: null }, STANDING_DB),
      createServiceContext(opened, null),
    ];

    wrong.forEach((context) => assert.throws(() => listServiceChecks(context), TypeError));
  });

  test('gives the database and its migrations as critical and the main Redis as not, and a check of the cache Redis only when it has one of its own', async (t) => {
    const shared = await openClients(t, REDIS_DOWN_ENV);
    const own = await openClients(t, { ...REDIS_DOWN_ENV, ...toRedisEnv(1, 'APP_CACHE_REDIS') });

    function describeChecks(context) {
      return listServiceChecks(context).map((check) => [check.name, check.isCritical]);
    }

    assert.deepEqual(describeChecks(createServiceContext(shared, STANDING_DB)), [
      [HEALTH_CHECK.MARIADB, true],
      [HEALTH_CHECK.REDIS, false],
      [HEALTH_CHECK.MIGRATION, true],
    ]);
    assert.deepEqual(describeChecks(createServiceContext(own, STANDING_DB)), [
      [HEALTH_CHECK.MARIADB, true],
      [HEALTH_CHECK.REDIS, false],
      [HEALTH_CHECK.CACHE_REDIS, false],
      [HEALTH_CHECK.MIGRATION, true],
    ]);
  });

  test('pings the database with the signal of the run, and is down when the ping fails', async (t) => {
    const opened = await openClients(t, REDIS_DOWN_ENV);
    const signals = [];
    const db = {
      ping: async ({ signal }) => {
        signals.push(signal);

        if (signals.length > 1) {
          throw new Error(FAILURE_TEXT);
        }

        return true;
      },
    };
    const registry = openServiceRegistry(createServiceContext(opened, db));

    assertResult(await registry.runCheck(HEALTH_CHECK.MARIADB), READY);
    assertResult(await registry.runCheck(HEALTH_CHECK.MARIADB), DOWN);
    assert.ok(signals.every((signal) => signal instanceof AbortSignal));
  });

  test('gives the database and its migrations down when it refuses connections', async (t) => {
    const opened = await openClients(t, REDIS_DOWN_ENV);
    const db = createDb(createTestConfig({ env: await createDownEnv() }).db);

    t.after(() => Promise.allSettled([db.close()]));

    const report = await openServiceRegistry(createServiceContext(opened, db)).runAll();

    assert.equal(report.status, HEALTH_STATUS.UNHEALTHY);
    assert.deepEqual([report.checks.mariadb.status, report.checks.migration.status], [DOWN, DOWN]);
  });
});

describe('listServiceChecks: Redis', () => {
  test('a client that is not ready is down at once, and nothing is sent to its Redis', async (t) => {
    const fake = await createFakeRedis(t);
    const opened = await openClients(t, toRedisEnv(fake.port));
    const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));
    const { result, durationMs } = await timeIt(() => registry.runCheck(HEALTH_CHECK.REDIS));

    assertResult(result, DOWN);
    assert.ok(durationMs < AT_ONCE_MS, `${durationMs} ms`);
    assert.deepEqual(fake.commands, []);
  });

  test('is ready when Redis answers PING, and down when it refuses it', async (t) => {
    const state = { isRefusing: false };
    const fake = await createFakeRedis(t, ([name]) => (name === 'ping' && state.isRefusing
      ? toRespError('MISCONF Redis is configured to save RDB snapshots')
      : null));
    const opened = await openClients(t, toRedisEnv(fake.port), { isConnected: true });
    const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));

    assertResult(await registry.runCheck(HEALTH_CHECK.REDIS), READY);
    state.isRefusing = true;
    assertResult(await registry.runCheck(HEALTH_CHECK.REDIS), DOWN);
    assert.ok(fake.commands.some(([name]) => name === 'ping'));
  });

  test('reads the eviction policy once for each connection, and warns once for each when the main Redis may evict', async (t) => {
    const fake = await createFakeRedis(t, answerPolicy('allkeys-lru'));
    const opened = await openClients(t, toRedisEnv(fake.port), { isConnected: true });
    const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));
    const message = 'Redis runs with the eviction policy allkeys-lru: it should be noeviction, since it holds the session marks, the limiter, the alert state, the idempotency keys and, without a cache Redis, the table versions';

    await registry.runCheck(HEALTH_CHECK.REDIS);
    await registry.runAll();
    await registry.runCheck(HEALTH_CHECK.REDIS);

    assert.equal(countPolicyReads(fake), 1);
    assert.deepEqual(findLogLines(opened.sink, message).map((line) => [line.level, line.redis]), [
      [LOG_LEVEL.WARN, { address: opened.redis.address, policy: 'allkeys-lru' }],
    ]);

    fake.kill();
    await waitFor(() => !opened.redis.isReady(), 'the client to lose its connection');
    await waitUntilReady(opened.redis);
    await registry.runCheck(HEALTH_CHECK.REDIS);
    await registry.runCheck(HEALTH_CHECK.REDIS);

    assert.equal(countPolicyReads(fake), 2);
    assert.equal(findLogLines(opened.sink, message).length, 2);
  });

  test('says nothing of a main Redis with noeviction', async (t) => {
    const fake = await createFakeRedis(t, answerPolicy('noeviction'));
    const opened = await openClients(t, toRedisEnv(fake.port), { isConnected: true });
    const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));

    assertResult(await registry.runCheck(HEALTH_CHECK.REDIS), READY);
    assert.equal(countPolicyReads(fake), 1);
    assert.deepEqual(opened.sink.lines.filter((line) => line.level >= LOG_LEVEL.WARN), []);
  });

  test('warns of a cache Redis of its own unless its policy is volatile-*: allkeys-* evicts the table versions, noeviction refuses writes', async (t) => {
    const policies = ['volatile-lru', 'volatile-ttl', 'allkeys-lfu', 'noeviction'];
    const warnings = await Promise.all(policies.map(async (policy) => {
      const main = await createFakeRedis(t, answerPolicy('noeviction'));
      const cache = await createFakeRedis(t, answerPolicy(policy));
      const opened = await openClients(t, { ...toRedisEnv(main.port), ...toRedisEnv(cache.port, 'APP_CACHE_REDIS') }, { isConnected: true });
      const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));

      assertResult(await registry.runCheck(HEALTH_CHECK.CACHE_REDIS), READY);

      return opened.sink.lines.filter((line) => line.level === LOG_LEVEL.WARN).map((line) => line.msg);
    }));

    assert.deepEqual(warnings, [
      [],
      [],
      ['Cache Redis runs with the eviction policy allkeys-lfu: it should be a volatile-* policy, since allkeys-* evicts the table versions and noeviction refuses the writes of the cache once it is full'],
      ['Cache Redis runs with the eviction policy noeviction: it should be a volatile-* policy, since allkeys-* evicts the table versions and noeviction refuses the writes of the cache once it is full'],
    ]);
  });

  test('a user that may not run INFO leaves the policy unknown and the check ready', async (t) => {
    const fake = await createFakeRedis(t, ([name, section]) => (name === 'info' && section === MEMORY_SECTION
      ? toRespError("NOPERM User app has no permissions to run the 'info' command")
      : null));
    const opened = await openClients(t, toRedisEnv(fake.port), { isConnected: true });
    const registry = openServiceRegistry(createServiceContext(opened, STANDING_DB));

    assertResult(await registry.runCheck(HEALTH_CHECK.REDIS), READY);
    assertResult(await registry.runCheck(HEALTH_CHECK.REDIS), READY);
    assert.equal(countPolicyReads(fake), 1);
    assert.equal(opened.sink.lines.some((line) => line.redis?.policy !== undefined), false);
  });
});

describe('createSchedulerCheck', () => {
  const { schedule } = createTestConfig();
  const staleAfterMs = convertStringToMs(schedule.tickStaleAfter);

  function createScheduler(state) {
    return { readState: () => ({ running: [], ...state }) };
  }

  test('requires a function that gives the scheduler, and config.schedule', () => {
    [[undefined, schedule], [{}, schedule], [() => null, undefined], [() => null, { tickStaleAfter: '0s' }]].forEach(([readScheduler, config]) => {
      assert.throws(() => createSchedulerCheck(readScheduler, config), TypeError);
    });
  });

  test('is a check of the scheduler that is not critical: the worker works without it', () => {
    const check = createSchedulerCheck(() => null, schedule);

    assert.deepEqual([check.name, check.isCritical, Object.isFrozen(check)], [HEALTH_CHECK.SCHEDULER, false, true]);
  });

  test('is down before the scheduler has started and while it does not run, ready while it runs and its last tick is fresh, and down once that tick is older than tickStaleAfter', async () => {
    const holder = { scheduler: null };
    const { registry } = openRegistry([createSchedulerCheck(() => holder.scheduler, schedule)]);

    async function readStatus(scheduler) {
      holder.scheduler = scheduler;

      return (await registry.runCheck(HEALTH_CHECK.SCHEDULER)).status;
    }

    const statuses = [
      await readStatus(null),
      await readStatus(createScheduler({ isRunning: false, lastTickPerfNow: null })),
      await readStatus(createScheduler({ isRunning: false, lastTickPerfNow: performance.now() })),
      await readStatus(createScheduler({ isRunning: true, lastTickPerfNow: performance.now() })),
      await readStatus(createScheduler({ isRunning: true, lastTickPerfNow: performance.now() - staleAfterMs + 1000 })),
      await readStatus(createScheduler({ isRunning: true, lastTickPerfNow: performance.now() - staleAfterMs })),
    ];

    assert.deepEqual(statuses, [DOWN, DOWN, DOWN, READY, READY, DOWN]);
  });

  test('takes no step of the wall clock for the age of the last tick: a tick that hangs stays down after a step back, a fresh one ready after a step forward', async (t) => {
    const stepMs = convertStringToMs('1h');
    const wallMs = Date.now();
    const clock = { stepMs: 0 };
    const holder = { scheduler: null };
    const { registry } = openRegistry([createSchedulerCheck(() => holder.scheduler, schedule)]);

    async function readStatus(lastTickPerfNow, wallStepMs) {
      clock.stepMs = wallStepMs;
      holder.scheduler = createScheduler({ isRunning: true, lastTickPerfNow });

      return (await registry.runCheck(HEALTH_CHECK.SCHEDULER)).status;
    }

    t.mock.method(Date, 'now', () => wallMs + clock.stepMs);

    assert.deepEqual([
      await readStatus(performance.now() - staleAfterMs, -stepMs),
      await readStatus(performance.now(), stepMs),
    ], [DOWN, READY]);
  });
});
