import { LIVE_PATH, startHealthServer } from '#core/health/server.js';
import { createLogger } from '#core/logger/index.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { openRawConnection, sendRawRequest } from '#root/tests/helper/socket.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';
const PREFIX = '/health';
const LIVE_URL = `${PREFIX}${LIVE_PATH}`;

const ALIVE = Object.freeze({ status: 'success', data: { isAlive: true } });
const NOT_FOUND = Object.freeze({ status: 'error', code: 'NOT_FOUND_ERROR', message: 'Not found' });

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

  test('takes a query string on the live path, and answers 404 in the envelope of NOT_FOUND_ERROR to any other path or method', async (t) => {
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
