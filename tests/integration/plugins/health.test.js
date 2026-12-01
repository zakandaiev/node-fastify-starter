import { migrateUp } from '#core/db/migrator.js';
import { readInfoField } from '#core/redis/index.js';
import { buildTestApp, errorBody, successBody } from '#root/tests/helper/app.js';
import { timeIt } from '#root/tests/helper/async.js';
import { createDownEnv, createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import {
  createTcpProxy,
  createTestRedis,
  readRedisEnv,
  REDIS_DOWN_ENV,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import { compact } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const READY_URL = '/health/ready';
const CACHE_REDIS_URL = '/health/cache-redis';

const UNAVAILABLE_CODE = 'SERVICE_UNAVAILABLE_ERROR';
const UNAVAILABLE_MESSAGE = 'Service unavailable';

// What a failure of a service says and the address it names: none of it may reach the answer of a probe.
const FAILURE_TEXT_REGEXP = /ECONNREFUSED|ER_[A-Z_]+|127\.0\.0\.1|Redis is not ready|lacks migrations/;

const NEWER_MIGRATION = Object.freeze({ version: 9999, name: 'newer_than_the_build' });
const INSERT_MIGRATION_SQL = `
  INSERT INTO _migrations (version, name, type, checksum, batch)
  VALUES (:version, :name, 'migration', REPEAT('0', 64), 99)
`;
const DELETE_MIGRATION_SQL = 'DELETE FROM _migrations WHERE type = \'migration\' AND version = :version';

const HUNG_TIMEOUT = '0.5s';
const HUNG_TIMEOUT_MS = 500;
const TIMER_SLACK_MS = 400;

const MEMORY_SECTION = 'memory';
const POLICY_FIELD = 'maxmemory_policy';

const testDb = await createTestDb();
const testRedis = await createTestRedis();

// The cache Redis of its own is the Redis of the tests, reached a second time.
function toCacheRedisEnv() {
  const env = readRedisEnv();

  return compact({
    APP_CACHE_REDIS_HOST: env.APP_REDIS_HOST,
    APP_CACHE_REDIS_PORT: env.APP_REDIS_PORT,
    APP_CACHE_REDIS_USER: env.APP_REDIS_USER,
    APP_CACHE_REDIS_PASSWORD: env.APP_REDIS_PASSWORD,
  });
}

async function connectClients(fastify) {
  const clients = [...new Set([fastify.redis, fastify.cacheRedis])];

  clients.forEach((redis) => redis.connect());
  await Promise.all(clients.map((redis) => waitUntilReady(redis)));

  return fastify;
}

// An app on the database of the file, its Redis connected unless it is told it is down.
async function openApp(t, { isRedisUp = true, ...sections } = {}) {
  const fastify = await testDb.buildApp({
    ...sections,
    env: { ...(isRedisUp ? {} : REDIS_DOWN_ENV), ...sections.env },
  });

  t.after(() => fastify.close());

  return isRedisUp
    ? connectClients(fastify)
    : fastify;
}

async function openAppOn(t, env) {
  const fastify = await buildTestApp({ env });

  t.after(() => fastify.close());

  return connectClients(fastify);
}

function readStatuses(checks) {
  Object.values(checks).forEach((check) => {
    assert.deepEqual(Object.keys(check), ['status', 'latencyMs']);
    assert.ok(Number.isInteger(check.latencyMs) && check.latencyMs >= 0, `latencyMs ${check.latencyMs}`);
  });

  return Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, check.status]));
}

function assertUnavailable(response) {
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), errorBody(response, UNAVAILABLE_CODE, UNAVAILABLE_MESSAGE, response.json().data));
  assert.equal(FAILURE_TEXT_REGEXP.test(response.payload), false, response.payload);

  return response.json().data;
}

async function readPolicy() {
  return readInfoField(await testRedis.admin.info(MEMORY_SECTION), POLICY_FIELD);
}

describe('health plugin on the database and Redis', { skip: testDb.skip || testRedis.skip }, () => {
  before(async () => {
    await testDb.run(() => migrateUp());
  });

  test('answers /health/ready 200 healthy with every check ready and its latency, no-store, and each check alone 200 ready', async (t) => {
    const fastify = await openApp(t);
    const ready = await fastify.inject(READY_URL);
    const checks = await Promise.all(['mariadb', 'redis', 'migration'].map((name) => fastify.inject(`/health/${name}`)));

    assert.equal(ready.statusCode, 200);
    assert.equal(ready.headers['cache-control'], 'no-store');
    assert.deepEqual(ready.json(), successBody(ready, ready.json().data));
    assert.equal(ready.json().data.status, 'healthy');
    assert.deepEqual(readStatuses(ready.json().data.checks), { mariadb: 'ready', redis: 'ready', migration: 'ready' });
    checks.forEach((response) => {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(readStatuses({ check: response.json().data }), { check: 'ready' });
    });
  });

  test('answers 200 degraded while Redis is down, and /health/redis 503 with its result', async (t) => {
    const fastify = await openApp(t, { isRedisUp: false });
    const [ready, redis] = await Promise.all([fastify.inject(READY_URL), fastify.inject('/health/redis')]);

    assert.equal(ready.statusCode, 200);
    assert.equal(ready.json().data.status, 'degraded');
    assert.deepEqual(readStatuses(ready.json().data.checks), { mariadb: 'ready', redis: 'down', migration: 'ready' });
    assert.deepEqual(readStatuses({ check: assertUnavailable(redis) }), { check: 'down' });
  });

  test('answers 503 unhealthy with the database and its migrations down for a database that refuses connections, with no text of the failure', async (t) => {
    const fastify = await openAppOn(t, await createDownEnv());
    const [ready, mariadb, migration] = await Promise.all([READY_URL, '/health/mariadb', '/health/migration'].map((url) => fastify.inject(url)));
    const report = assertUnavailable(ready);

    assert.equal(ready.headers['retry-after'], '60');
    assert.equal(report.status, 'unhealthy');
    assert.deepEqual(readStatuses(report.checks), { mariadb: 'down', redis: 'ready', migration: 'down' });
    assert.deepEqual([assertUnavailable(mariadb).status, assertUnavailable(migration).status], ['down', 'down']);
  });

  test('answers 503 with the migrations down on a database without the migrations of this build', async (t) => {
    const empty = await testDb.createNeighbour(t);
    const fastify = await openAppOn(t, { ...testDb.env, APP_DATABASE_NAME: empty });
    const [ready, migration] = await Promise.all([fastify.inject(READY_URL), fastify.inject('/health/migration')]);
    const report = assertUnavailable(ready);

    assert.equal(report.status, 'unhealthy');
    assert.deepEqual(readStatuses(report.checks), { mariadb: 'ready', redis: 'ready', migration: 'down' });
    assert.equal(assertUnavailable(migration).status, 'down');
  });

  test('answers 200 when the database holds a migration newer than the build: a rollback by the tag of an image leaves it there', async (t) => {
    await testDb.readRows(INSERT_MIGRATION_SQL, NEWER_MIGRATION);
    t.after(() => testDb.readRows(DELETE_MIGRATION_SQL, NEWER_MIGRATION));

    const fastify = await openApp(t);
    const [ready, migration] = await Promise.all([fastify.inject(READY_URL), fastify.inject('/health/migration')]);

    assert.equal(ready.statusCode, 200);
    assert.equal(ready.json().data.status, 'healthy');
    assert.deepEqual([migration.statusCode, migration.json().data.status], [200, 'ready']);
  });

  test('answers a database that hangs with a timeout at healthCheckTimeout, and the latency of the deadline', async (t) => {
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));
    const fastify = await openApp(t, { env: proxy.databaseEnv, app: { healthCheckTimeout: HUNG_TIMEOUT } });

    assert.equal((await fastify.inject('/health/mariadb')).statusCode, 200);
    proxy.freeze();

    const { result: response, durationMs } = await timeIt(() => fastify.inject('/health/mariadb'));
    const result = assertUnavailable(response);

    assert.equal(result.status, 'timeout');
    assert.ok(durationMs >= HUNG_TIMEOUT_MS - 1 && durationMs < HUNG_TIMEOUT_MS + TIMER_SLACK_MS, `${durationMs} ms`);
    assert.ok(result.latencyMs >= HUNG_TIMEOUT_MS - 1 && result.latencyMs < HUNG_TIMEOUT_MS + TIMER_SLACK_MS, `latencyMs ${result.latencyMs}`);
  });

  test('has /health/cache-redis only with a Redis of its own for the cache: 404 without one, 200 ready with one that is up', async (t) => {
    const shared = await openApp(t);
    const own = await openApp(t, { env: toCacheRedisEnv() });
    const [missing, present, ready] = await Promise.all([shared.inject(CACHE_REDIS_URL), own.inject(CACHE_REDIS_URL), own.inject(READY_URL)]);

    assert.deepEqual([missing.statusCode, missing.json().code], [404, 'NOT_FOUND_ERROR']);
    assert.deepEqual([present.statusCode, present.json().data.status], [200, 'ready']);
    assert.deepEqual(readStatuses(ready.json().data.checks), {
      mariadb: 'ready',
      redis: 'ready',
      'cache-redis': 'ready',
      migration: 'ready',
    });
  });

  test('warns once for each connection of a Redis whose eviction policy does not fit it: the main one must keep every key, the cache one may evict only what has a TTL', async (t) => {
    const sink = createLogSink();
    const fastify = await openApp(t, { env: toCacheRedisEnv(), logger: { level: 'info', stream: sink.stream } });
    const policy = await readPolicy();

    await fastify.inject(READY_URL);
    await fastify.inject(READY_URL);
    await fastify.inject(CACHE_REDIS_URL);

    const main = findLogLines(sink, `Redis runs with the eviction policy ${policy}: it should be noeviction, since it holds the session marks, the limiter, the alert state, the idempotency keys and, without a cache Redis, the table versions`);
    const cache = findLogLines(sink, `Cache Redis runs with the eviction policy ${policy}: it should be a volatile-* policy, since allkeys-* evicts the table versions and noeviction refuses the writes of the cache once it is full`);

    assert.equal(main.length, policy === 'noeviction' ? 0 : 1);
    assert.equal(cache.length, policy.startsWith('volatile-') ? 0 : 1);
    assert.ok([...main, ...cache].every((line) => line.redis.policy === policy));
  });
});
