import { createHealthRegistry } from '#core/health/index.js';
import { LIVE_PATH, READY_PATH, startHealthServer } from '#core/health/server.js';
import { createLogger } from '#core/logger/index.js';
import { HEALTH_CHECK } from '#enums/health.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { openRawConnection, parseRawResponse, sendRawRequest } from '#root/tests/helper/socket.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';
const PREFIX = '/health';
const LIVE_URL = `${PREFIX}${LIVE_PATH}`;
const READY_URL = `${PREFIX}${READY_PATH}`;

const ALIVE = Object.freeze({ status: 'success', data: { isAlive: true } });
const NOT_FOUND = Object.freeze({ status: 'error', code: 'NOT_FOUND_ERROR', message: 'Not found' });
const UNAVAILABLE = Object.freeze({ status: 'error', code: 'SERVICE_UNAVAILABLE_ERROR', message: 'Service unavailable' });

const FAILURE_TEXT = 'connect ECONNREFUSED 10.0.0.5:3306';

// Far below the five seconds Node keeps an idle connection for, and the minute it waits for the head of a request.
const PROMPT_CLOSE_MS = 1000;

// Long enough for the server to have taken the connection and the first bytes of its request.
const SETTLE_MS = 100;

const log = createLogger(createTestConfig().logger);

async function openHealth(t, options = {}) {
  const health = await startHealthServer({
    port: 0,
    host: LOOPBACK,
    prefix: PREFIX,
    log,
    ...options,
  });

  t.after(() => health.close());

  return { health, url: `http://${LOOPBACK}:${health.address.port}` };
}

async function readAnswer(response) {
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    cacheControl: response.headers.get('cache-control'),
    contentLength: response.headers.get('content-length'),
    body: await response.text(),
  };
}

describe('startHealthServer', () => {
  test('answers GET of the live path with 200 and { isAlive: true } in the envelope, JSON in UTF-8 that nobody stores', async (t) => {
    const { health, url } = await openHealth(t);
    const live = await readAnswer(await fetch(`${url}${LIVE_URL}`));

    assert.equal(health.address.address, LOOPBACK);
    assert.equal(live.status, 200);
    assert.deepEqual(JSON.parse(live.body), ALIVE);
    assert.equal(live.contentType, 'application/json; charset=utf-8');
    assert.equal(live.cacheControl, 'no-store');
    assert.equal(Number(live.contentLength), Buffer.byteLength(live.body));
  });

  test('answers HEAD of the live path with 200, the length of the answer to GET and no body', async (t) => {
    const { health } = await openHealth(t);
    const answer = await sendRawRequest(health.address.port, `HEAD ${LIVE_URL} HTTP/1.1\r\nHost: ${LOOPBACK}\r\nConnection: close\r\n\r\n`);
    const [head, body] = answer.split('\r\n\r\n');

    assert.match(head, /^HTTP\/1\.1 200 OK/);
    assert.match(head, new RegExp(`content-length: ${Buffer.byteLength(JSON.stringify(ALIVE))}`, 'i'));
    assert.equal(body, '');
  });

  test('takes a query string on the live path, and without a registry answers 404 in the envelope of NOT_FOUND_ERROR to any other path or method, /ready among them', async (t) => {
    const { url } = await openHealth(t);
    const [query, other, root, post, deeper] = await Promise.all([
      fetch(`${url}${LIVE_URL}?probe=1`),
      fetch(`${url}${PREFIX}/ready`),
      fetch(`${url}/`),
      fetch(`${url}${LIVE_URL}`, { method: 'POST' }),
      fetch(`${url}${LIVE_URL}/`),
    ].map(async (request) => readAnswer(await request)));

    assert.equal(query.status, 200);
    assert.deepEqual([other, root, post, deeper].map((answer) => [answer.status, JSON.parse(answer.body)]), [other, root, post, deeper].map(() => [404, NOT_FOUND]));
    assert.deepEqual([other.contentType, other.cacheControl], ['application/json; charset=utf-8', 'no-store']);
  });

  test('serves the live path under the prefix it is given', async (t) => {
    const { url } = await openHealth(t, { prefix: '/probe' });
    const [moved, old] = await Promise.all([fetch(`${url}/probe${LIVE_PATH}`), fetch(`${url}${LIVE_URL}`)]);

    assert.deepEqual([moved.status, old.status], [200, 404]);
  });

  test('rejects when its port is taken', async (t) => {
    const { health } = await openHealth(t);
    const error = await rejectionOf(startHealthServer({
      port: health.address.port,
      host: LOOPBACK,
      prefix: PREFIX,
      log,
    }));

    assert.equal(error.code, 'EADDRINUSE');
  });

  test('close() ends the connections at once, a kept alive one and one whose request never ends, and a second call waits for the first', async (t) => {
    const { health, url } = await openHealth(t);

    await fetch(`${url}${LIVE_URL}`, { keepalive: true });

    const stalled = await openRawConnection(health.address.port);

    await stalled.write(`GET ${LIVE_URL} HTTP/1.1\r\nHost: ${LOOPBACK}\r\n`);
    await sleep(SETTLE_MS);

    const first = health.close();

    assert.equal(health.close(), first);

    const { result, durationMs } = await timeIt(() => first);

    assert.equal(result, true);
    assert.ok(durationMs < PROMPT_CLOSE_MS, `close() took ${Math.round(durationMs)} ms`);
    assert.equal(await stalled.closed, '');
    await assert.rejects(fetch(`${url}${LIVE_URL}`));
  });

  test('requires a port, 0 for any, a host, the prefix of the health routes and a logger', async () => {
    const valid = {
      port: 0,
      host: LOOPBACK,
      prefix: PREFIX,
      log,
    };
    const wrong = [
      undefined,
      { ...valid, port: -1 },
      { ...valid, port: '4174' },
      { ...valid, port: 1.5 },
      { ...valid, host: '' },
      { ...valid, prefix: '' },
      { ...valid, log: {} },
    ];

    await Promise.all(wrong.map((options) => assert.rejects(startHealthServer(options), TypeError, JSON.stringify(options))));
  });
});

// A database that is critical and a Redis that is not, each down while its flag says so.
function openSwitchedRegistry() {
  const isDown = { database: false, redis: false };

  function toCheck(name, flag, isCritical) {
    return {
      name,
      isCritical,
      check: async () => {
        if (isDown[flag]) {
          throw new Error(FAILURE_TEXT);
        }

        return true;
      },
    };
  }

  const registry = createHealthRegistry([
    toCheck(HEALTH_CHECK.MARIADB, 'database', true),
    toCheck(HEALTH_CHECK.REDIS, 'redis', false),
  ], { timeout: '5s', log });

  return { registry, isDown };
}

// Results that never change, unlike the latency a real check tells: the answers to GET and to HEAD are the same bytes.
const FIXED_REGISTRY = Object.freeze({
  names: [HEALTH_CHECK.REDIS],
  runAll: async () => ({
    status: 'unhealthy',
    checks: { [HEALTH_CHECK.MARIADB]: { status: 'down', latencyMs: 12 }, [HEALTH_CHECK.REDIS]: { status: 'ready', latencyMs: 3 } },
  }),
  runCheck: async () => ({ status: 'ready', latencyMs: 3 }),
});

async function readJson(url) {
  const answer = await readAnswer(await fetch(url));

  return { ...answer, body: JSON.parse(answer.body) };
}

function readStatuses(body) {
  return [body.data.status, ...Object.values(body.data.checks).map((check) => check.status)];
}

describe('startHealthServer with a registry', () => {
  test('answers /ready with the report of every check: 200 while no critical check fails, and 503 in the envelope of SERVICE_UNAVAILABLE_ERROR with the report once one does', async (t) => {
    const { registry, isDown } = openSwitchedRegistry();
    const { url } = await openHealth(t, { registry });
    const healthy = await readJson(`${url}${READY_URL}`);

    isDown.redis = true;

    const degraded = await readJson(`${url}${READY_URL}`);

    isDown.database = true;

    const unhealthy = await readJson(`${url}${READY_URL}`);

    assert.deepEqual([healthy.status, degraded.status, unhealthy.status], [200, 200, 503]);
    assert.deepEqual(readStatuses(healthy.body), ['healthy', 'ready', 'ready']);
    assert.deepEqual(readStatuses(degraded.body), ['degraded', 'ready', 'down']);
    assert.deepEqual(readStatuses(unhealthy.body), ['unhealthy', 'down', 'down']);
    assert.deepEqual(Object.keys(healthy.body), ['status', 'data']);
    assert.deepEqual({ ...unhealthy.body, data: undefined }, { ...UNAVAILABLE, data: undefined });
    assert.ok(Number.isInteger(unhealthy.body.data.checks.mariadb.latencyMs));
    assert.equal(JSON.stringify([healthy, degraded, unhealthy]).includes('ECONNREFUSED'), false);
    [healthy, degraded, unhealthy].forEach((answer) => assert.deepEqual([answer.contentType, answer.cacheControl], ['application/json; charset=utf-8', 'no-store']));
  });

  test('answers each check under its own name: 200 while it is ready, 503 once it is not, critical or not', async (t) => {
    const { registry, isDown } = openSwitchedRegistry();
    const { url } = await openHealth(t, { registry });
    const ready = await readJson(`${url}${PREFIX}/redis`);

    isDown.redis = true;

    const [down, database] = await Promise.all([readJson(`${url}${PREFIX}/redis?probe=1`), readJson(`${url}${PREFIX}/mariadb`)]);

    assert.deepEqual([ready.status, down.status, database.status], [200, 503, 200]);
    assert.deepEqual(Object.keys(ready.body.data), ['status', 'latencyMs']);
    assert.equal(ready.body.data.status, 'ready');
    assert.deepEqual({ ...down.body, data: undefined }, { ...UNAVAILABLE, data: undefined });
    assert.equal(down.body.data.status, 'down');
  });

  test('answers HEAD of /ready and of a check with the status and the length of the answer to GET, and no body', async (t) => {
    const { health, url } = await openHealth(t, { registry: FIXED_REGISTRY });
    const paths = [READY_URL, `${PREFIX}/redis`];
    const gets = await Promise.all(paths.map(async (path) => readAnswer(await fetch(`${url}${path}`))));
    const heads = await Promise.all(paths.map(async (path) => parseRawResponse(await sendRawRequest(health.address.port, `HEAD ${path} HTTP/1.1\r\nHost: ${LOOPBACK}\r\nConnection: close\r\n\r\n`))));

    assert.deepEqual(gets.map((get) => get.status), [503, 200]);
    assert.deepEqual(
      heads.map((head) => [head.statusCode, Number(head.headers['content-length']), head.body]),
      gets.map((get) => [get.status, Buffer.byteLength(get.body), '']),
    );
  });

  test('answers 404 to any other path or method, a check the registry has not among them', async (t) => {
    const { registry } = openSwitchedRegistry();
    const { url } = await openHealth(t, { registry });
    const answers = await Promise.all([
      fetch(`${url}${PREFIX}/migration`),
      fetch(`${url}${PREFIX}/cache-redis`),
      fetch(`${url}${READY_URL}`, { method: 'POST' }),
      fetch(`${url}${READY_URL}/`),
      fetch(`${url}/ready`),
    ].map(async (request) => readAnswer(await request)));

    assert.deepEqual(answers.map((answer) => [answer.status, JSON.parse(answer.body)]), answers.map(() => [404, NOT_FOUND]));
  });

  test('answers 500 and logs the error when the registry fails, and goes on serving', async (t) => {
    const sink = createLogSink();
    const failing = {
      names: [],
      runCheck: async () => true,
      runAll: async () => {
        throw new Error('The registry broke');
      },
    };
    const { url } = await openHealth(t, {
      registry: failing,
      log: createLogger(createTestConfig({ logger: { level: 'info', stream: sink.stream } }).logger),
    });
    const broken = await readJson(`${url}${READY_URL}`);
    const live = await readJson(`${url}${LIVE_URL}`);

    assert.deepEqual([broken.status, broken.body], [500, { status: 'error', code: 'SERVER_ERROR', message: 'Server error' }]);
    assert.equal(findLogLines(sink, 'The health server could not run its checks')[0].err.message, 'The registry broke');
    assert.equal(live.status, 200);
  });

  test('requires the registry, when given, to be one of createHealthRegistry()', async () => {
    const valid = {
      port: 0,
      host: LOOPBACK,
      prefix: PREFIX,
      log,
    };
    const wrong = [null, {}, { names: [], runAll: () => true }, { names: 'mariadb', runAll: () => true, runCheck: () => true }];

    await Promise.all(wrong.map((registry) => assert.rejects(startHealthServer({ ...valid, registry }), TypeError, JSON.stringify(registry))));
  });
});
