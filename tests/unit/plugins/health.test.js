import { MODE } from '#config/env.js';
import { createRateLimitConfig } from '#config/rate-limit.js';
import {
  buildTestApp,
  describeAnswer,
  errorBody,
  successBody,
} from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { issueFor } from '#root/tests/helper/guard.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const LIVE_URL = '/health/live';
const READY_URL = '/health/ready';
const CHECK_URLS = Object.freeze(['/health/mariadb', '/health/redis', '/health/migration']);
const CACHE_REDIS_URL = '/health/cache-redis';
const PING_URL = '/api/v1/system/ping';

// Nothing listens on port 1: a cache Redis of its own that is down.
const CACHE_REDIS_DOWN_ENV = Object.freeze({ APP_CACHE_REDIS_HOST: '127.0.0.1', APP_CACHE_REDIS_PORT: '1' });

const UNAVAILABLE_CODE = 'SERVICE_UNAVAILABLE_ERROR';
const UNAVAILABLE_MESSAGE = 'Service unavailable';
const ME_URL = '/api/v1/auth/me';
const SPEC_URL = '/docs/json';

const ALIVE = Object.freeze({ isAlive: true });
const ALIVE_SCHEMA = Object.freeze({ type: 'object', properties: { isAlive: { type: 'boolean' } } });

// A socket of the internet: a request of the own network that names no client is never counted.
const PUBLIC_CLIENT = Object.freeze({ remoteAddress: '8.8.8.8' });
const PROBES_PER_METHOD = 5;
const ONE_REQUEST = Object.freeze({ max: 1, window: '1m' });

// Any work of the event loop is pressure: the check refuses every request a sample or two after the start.
const PRESSURE_OF_ANY_WORK = Object.freeze({
  maxEventLoopDelay: '1s',
  maxEventLoopUtilization: Number.MIN_VALUE,
  utilizationWindow: '0.1s',
  sampleInterval: '0.1s',
});

async function buildHealthApp(t, sections) {
  const fastify = await buildTestApp(sections);

  t.after(() => fastify.close());

  return fastify;
}

function probeLive(fastify) {
  return Promise.all(['GET', 'HEAD'].flatMap((method) => Array.from(
    { length: PROBES_PER_METHOD },
    () => fastify.inject({ method, url: LIVE_URL, ...PUBLIC_CLIENT }),
  )));
}

function readStatuses(responses) {
  return responses.map((response) => response.statusCode);
}

describe('health plugin: GET /health/live', () => {
  test('answers 200 with { isAlive: true } in the envelope, and its HEAD twin 200 without a body', async (t) => {
    const fastify = await buildHealthApp(t);
    const [live, head] = await Promise.all([fastify.inject(LIVE_URL), fastify.inject({ method: 'HEAD', url: LIVE_URL })]);

    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), successBody(live, ALIVE));
    assert.deepEqual([head.statusCode, head.payload], [200, '']);
  });

  test('answers while the database and Redis are down: it asks neither, where a route that needs them answers 503', async (t) => {
    const fastify = await buildDownApp(t);
    const [live, me] = await Promise.all([fastify.inject(LIVE_URL), fastify.inject({ url: ME_URL, headers: issueFor(fastify).headers })]);

    assert.deepEqual(readStatuses([live, me]), [200, 503]);
    assert.deepEqual(live.json(), successBody(live, ALIVE));
  });

  test('is outside the limiter: its probes take nothing of the quota of an address, and an address that has spent it still gets every answer', async (t) => {
    const fastify = await buildHealthApp(t, { rateLimit: { tiers: { ...createRateLimitConfig().tiers, guest: ONE_REQUEST } } });
    const before = await probeLive(fastify);
    const limited = await mapSeries([PING_URL, PING_URL], (url) => fastify.inject({ url, ...PUBLIC_CLIENT }));
    const after = await probeLive(fastify);

    assert.deepEqual(readStatuses(limited), [200, 429]);
    assert.deepEqual(readStatuses([...before, ...after]), [...before, ...after].map(() => 200));
  });

  test('answers under pressure, its HEAD twin too, while the other routes answer 503', async (t) => {
    const fastify = await buildHealthApp(t, { app: { pressure: PRESSURE_OF_ANY_WORK } });
    const refused = await waitFor(async () => {
      const response = await fastify.inject(PING_URL);

      return response.statusCode === 503 && response;
    }, 'a 503 of the pressure check');
    const [live, head] = await Promise.all([fastify.inject(LIVE_URL), fastify.inject({ method: 'HEAD', url: LIVE_URL })]);

    assert.equal(refused.json().code, 'SERVICE_UNAVAILABLE_ERROR');
    assert.deepEqual(readStatuses([live, head]), [200, 200]);
    assert.deepEqual(live.json(), successBody(live, ALIVE));
  });

  test('is documented in dev mode once, without its HEAD twin, under the tag Health and without security', async (t) => {
    const fastify = await buildHealthApp(t, { env: { APP_MODE: MODE.DEV } });
    const spec = await fastify.inject(SPEC_URL);
    const path = spec.json().paths[LIVE_URL];

    assert.equal(spec.statusCode, 200);
    assert.deepEqual(Object.keys(path), ['get']);
    assert.deepEqual(path.get.tags, ['Health']);
    assert.equal(Object.hasOwn(path.get, 'security'), false);
    assert.deepEqual(Object.keys(path.get.responses), ['200']);
    assert.deepEqual(path.get.responses['200'].content['application/json'].schema.properties.data, ALIVE_SCHEMA);
  });
});

// Each check of a report with its status, and a whole number of milliseconds for each.
function readCheckStatuses(checks) {
  Object.values(checks).forEach((check) => {
    assert.deepEqual(Object.keys(check), ['status', 'latencyMs']);
    assert.ok(Number.isInteger(check.latencyMs) && check.latencyMs >= 0, `latencyMs ${check.latencyMs}`);
  });

  return Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, check.status]));
}

describe('health plugin: GET /health/ready and a route for each check', () => {
  test('answers 503 SERVICE_UNAVAILABLE_ERROR with Retry-After, no-store and the report as data while the database is down, with no text of any failure', async (t) => {
    const fastify = await buildDownApp(t);
    const response = await fastify.inject(READY_URL);
    const answer = describeAnswer(response);

    assert.equal(answer.statusCode, 503);
    assert.deepEqual(answer.body, errorBody(response, UNAVAILABLE_CODE, UNAVAILABLE_MESSAGE, answer.body.data));
    assert.deepEqual([answer.retryAfter, answer.cacheControl], ['60', 'no-store']);
    assert.equal(answer.body.data.status, 'unhealthy');
    assert.deepEqual(readCheckStatuses(answer.body.data.checks), { mariadb: 'down', redis: 'down', migration: 'down' });
    assert.equal(/ECONNREFUSED|127\.0\.0\.1/.test(response.payload), false);
  });

  test('answers each check under its own name, 503 with its result as data when it is not ready, and its HEAD twin too', async (t) => {
    const fastify = await buildDownApp(t);
    const responses = await Promise.all(CHECK_URLS.map((url) => fastify.inject(url)));
    const heads = await Promise.all([READY_URL, ...CHECK_URLS].map((url) => fastify.inject({ method: 'HEAD', url })));

    responses.forEach((response) => {
      const { data } = response.json();

      assert.deepEqual(response.json(), errorBody(response, UNAVAILABLE_CODE, UNAVAILABLE_MESSAGE, data));
      assert.deepEqual(readCheckStatuses({ check: data }), { check: 'down' });
    });
    assert.deepEqual(heads.map((head) => [head.statusCode, head.payload]), heads.map(() => [503, '']));
  });

  test('has no route for the cache Redis without a Redis of its own, the plain 404 of an unknown path, and one with it', async (t) => {
    const [shared, own] = await Promise.all([buildDownApp(t), buildDownApp(t, { env: CACHE_REDIS_DOWN_ENV })]);
    const [missing, present, report] = await Promise.all([
      shared.inject(CACHE_REDIS_URL),
      own.inject(CACHE_REDIS_URL),
      own.inject(READY_URL),
    ]);

    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), errorBody(missing, 'NOT_FOUND_ERROR', 'Not found'));
    assert.equal(present.statusCode, 503);
    assert.equal(present.json().data.status, 'down');
    assert.deepEqual(Object.keys(report.json().data.checks), ['mariadb', 'redis', 'cache-redis', 'migration']);
  });

  test('is under the pressure check: a process under pressure is not ready, and none of its checks runs', async (t) => {
    const fastify = await buildDownApp(t, { app: { pressure: PRESSURE_OF_ANY_WORK } });

    await waitFor(async () => (await fastify.inject(PING_URL)).statusCode === 503, 'a 503 of the pressure check');

    const responses = await Promise.all([READY_URL, ...CHECK_URLS].map((url) => fastify.inject(url)));

    responses.forEach((response) => {
      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), errorBody(response, UNAVAILABLE_CODE, UNAVAILABLE_MESSAGE));
    });
  });

  test('counts the probes of an address of the internet in the limiter, and leaves those of the own network outside it', async (t) => {
    const fastify = await buildDownApp(t, { rateLimit: { tiers: { ...createRateLimitConfig().tiers, guest: ONE_REQUEST } } });
    const outside = await mapSeries([READY_URL, READY_URL], (url) => fastify.inject({ url, ...PUBLIC_CLIENT }));
    const inside = await mapSeries(Array.from({ length: PROBES_PER_METHOD }, () => READY_URL), (url) => fastify.inject(url));

    assert.deepEqual(readStatuses(outside), [503, 429]);
    assert.deepEqual(readStatuses(inside), inside.map(() => 503));
  });

  test('is documented in dev mode under the tag Health without security: 200 with the report or the result, and 503 with them as data', async (t) => {
    const fastify = await buildHealthApp(t, { env: { APP_MODE: MODE.DEV } });
    const { paths } = (await fastify.inject(SPEC_URL)).json();
    const checkData = {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['ready', 'down', 'timeout'] },
        latencyMs: { type: 'integer' },
      },
    };

    function readData(operation, statusCode) {
      return operation.responses[statusCode].content['application/json'].schema.properties.data;
    }

    [READY_URL, ...CHECK_URLS].forEach((url) => {
      assert.deepEqual(Object.keys(paths[url]), ['get'], url);
      assert.deepEqual(paths[url].get.tags, ['Health']);
      assert.equal(Object.hasOwn(paths[url].get, 'security'), false);
      assert.deepEqual(Object.keys(paths[url].get.responses), ['200', '503']);
    });
    assert.equal(paths[CACHE_REDIS_URL], undefined);
    CHECK_URLS.forEach((url) => {
      assert.deepEqual(readData(paths[url].get, '200'), checkData);
      assert.deepEqual(readData(paths[url].get, '503'), checkData);
    });
    assert.deepEqual(readData(paths[READY_URL].get, '503'), readData(paths[READY_URL].get, '200'));
    assert.deepEqual(readData(paths[READY_URL].get, '200'), {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] },
        checks: {
          type: 'object',
          properties: { mariadb: checkData, redis: checkData, migration: checkData },
        },
      },
    });
  });
});
