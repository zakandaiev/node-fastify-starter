import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import useClosing from '#root/src/plugins/075.closing.js';
import { buildTestApp, errorBody } from '#root/tests/helper/app.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { openRawConnection, parseRawResponse, sendRawRequest } from '#root/tests/helper/socket.js';
import { convertStringToMs, convertStringToSeconds } from '#utils/date.js';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';

const LIVE_URL = '/health/live';
const ITEMS_URL = '/items';
const UNROUTED_URL = '/nowhere';
const UPLOAD_URL = '/uploads';

const EXPIRED_MESSAGE = 'The close stopped waiting for the handlers still running';

const SHORT_CLOSE_TIMEOUT = '0.5s';

const SHORT_STREAM_CLOSE_TIMEOUT = '0.2s';
const SHORT_CLOSE_MS = convertStringToMs(SHORT_CLOSE_TIMEOUT);
const DEFAULT_CLOSE_MS = convertStringToMs(createTestConfig().app.closeTimeout);

// A timer may fire a little before its time by the clock of performance.now().
const EARLY_MS = 20;
const LATE_MS = 1500;

const STALLED_CLIENT_MS = 5000;

const SETTLE_MS = 100;

const NEVER = new Promise(() => {});
const SERVED = Object.freeze({ isServed: true });
const STAND_IN_CLOSED = 'the plugin before it closed';
const HANDLER_RELEASED = 'the handler was released';
const HANDLER_ENDED = 'the handler ended';
const ANSWER_START = 'the answer begins';
const ROUTE_TEXT = 'inner text of a route';
const HOOK_TEXT = 'inner text of a hook';

function toRawRequest(path, { method = HTTP_METHOD.GET, headers = [] } = {}) {
  return [`${method} ${path} HTTP/1.1`, 'Host: localhost', ...headers, '', ''].join(CRLF);
}

function toStalledUpload(path) {
  const head = toRawRequest(path, { method: HTTP_METHOD.POST, headers: ['Content-Type: application/json', 'Content-Length: 1024'] });

  return `${head}{"name":`;
}

function parseAnswer(text) {
  const { statusCode, headers, body } = parseRawResponse(text);

  return { statusCode, headers, body: JSON.parse(body) };
}

function describeRawAnswer({ statusCode, headers, body }) {
  return {
    statusCode,
    body,
    retryAfter: headers[HEADER.RETRY_AFTER],
    cacheControl: headers[HEADER.CACHE_CONTROL],
    connection: headers[HEADER.CONNECTION],
  };
}

function holdClose(fastify) {
  const reached = Promise.withResolvers();
  const released = Promise.withResolvers();

  fastify.addHook('preClose', async () => {
    reached.resolve(true);
    await released.promise;
  });

  return { reached: reached.promise, release: () => released.resolve(true) };
}

async function buildClosingApp(t, app = {}) {
  const sink = createLogSink();
  const realtime = app.closeTimeout === SHORT_CLOSE_TIMEOUT
    ? { closeTimeout: SHORT_STREAM_CLOSE_TIMEOUT }
    : {};
  const fastify = await buildTestApp({ app, realtime, logger: { level: 'warn', stream: sink.stream } });
  const gate = holdClose(fastify);

  t.after(() => {
    gate.release();

    return fastify.close();
  });

  return { fastify, sink, gate };
}

async function listen(fastify) {
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return fastify.server.address().port;
}

function declareHeld(fastify, url, { failure = null } = {}) {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();

  fastify.get(url, async () => {
    started.resolve(true);
    await finish.promise;

    if (failure) {
      throw failure;
    }

    return SERVED;
  });

  return { started: started.promise, finish: () => finish.resolve(true) };
}

function failServerErrorBodies(fastify) {
  fastify.addHook('onSend', async (request, reply) => {
    if (reply.statusCode >= HTTP_STATUS.INTERNAL_SERVER_ERROR) {
      throw new Error(HOOK_TEXT);
    }
  });
}

function declareNeverEnding(fastify, url) {
  const calls = { count: 0 };

  fastify.get(url, async () => {
    calls.count += 1;
    await NEVER;
  });

  return calls;
}

function createStandIn(events) {
  return async function useStandIn(fastify) {
    fastify.addHook('onClose', async () => {
      events.push(STAND_IN_CLOSED);
    });
  };
}

// Not the app: the stand-in of the db plugin has to be registered before the closing plugin, and autoload loads all of
// src/plugins at once.
async function buildStandInApp(t, events) {
  const fastify = Fastify({ return503OnClosing: false });

  t.after(() => fastify.close());
  fastify.decorate('config', createTestConfig());
  await fastify.register(createStandIn(events));
  await fastify.register(useClosing);

  return fastify;
}

function assertNearDeadline(durationMs) {
  assert.ok(durationMs >= SHORT_CLOSE_MS - EARLY_MS && durationMs < SHORT_CLOSE_MS + LATE_MS, `the close took ${durationMs} ms`);
}

describe('closing plugin: requests while the app closes', () => {
  test('answers one that comes during the close with the envelope 503 SERVICE_UNAVAILABLE_ERROR, its Retry-After and Connection: close, not with the 503 of Fastify: /health/live and a path with no route too', async (t) => {
    const { fastify, gate } = await buildClosingApp(t);
    const calls = [];

    fastify.get(ITEMS_URL, async () => {
      calls.push(true);

      return SERVED;
    });

    const port = await listen(fastify);
    const closing = fastify.close();

    await gate.reached;

    const answers = (await Promise.all([LIVE_URL, ITEMS_URL, UNROUTED_URL].map((url) => sendRawRequest(port, toRawRequest(url))))).map(parseAnswer);

    gate.release();
    await closing;

    answers.forEach((answer) => {
      assert.deepEqual(describeRawAnswer(answer), {
        statusCode: 503,
        body: errorBody(answer, 'SERVICE_UNAVAILABLE_ERROR', 'Service unavailable'),
        retryAfter: String(convertStringToSeconds(fastify.config.app.unavailableRetryAfter)),
        cacheControl: 'no-store',
        connection: 'close',
      });
    });
    assert.deepEqual(calls, []);
  });

  test('ends the keep-alive connection of a request under way when the close began: its answer carries Connection: close, and the close ends with it, long before the deadline', async (t) => {
    const { fastify, sink, gate } = await buildClosingApp(t);
    const held = declareHeld(fastify, ITEMS_URL);
    const port = await listen(fastify);
    const connection = await openRawConnection(port);

    await connection.write(toRawRequest(ITEMS_URL));
    await held.started;

    const closing = fastify.close();

    await gate.reached;
    gate.release();

    const { result: [text], durationMs } = await timeIt(() => {
      held.finish();

      return Promise.all([connection.closed, closing]);
    });
    const answer = parseAnswer(text);

    assert.deepEqual([answer.statusCode, answer.headers[HEADER.CONNECTION], answer.body], [200, 'close', SERVED]);
    assert.ok(durationMs < DEFAULT_CLOSE_MS / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, EXPIRED_MESSAGE), []);
  });

  test('ends the keep-alive connection of a request under way whose error body an onSend hook fails on: the raw 500 keeps Connection: close, and the close ends with it, long before the deadline', async (t) => {
    const { fastify, sink, gate } = await buildClosingApp(t);
    const held = declareHeld(fastify, ITEMS_URL, { failure: new Error(ROUTE_TEXT) });

    failServerErrorBodies(fastify);

    const port = await listen(fastify);
    const connection = await openRawConnection(port);

    await connection.write(toRawRequest(ITEMS_URL));
    await held.started;

    const closing = fastify.close();

    await gate.reached;
    gate.release();
    // server.close() has reaped the idle sockets by then: an answer before it leaves a socket it reaps, header or not.
    await sleep(SETTLE_MS);

    const { result: [text], durationMs } = await timeIt(() => {
      held.finish();

      return Promise.all([connection.closed, closing]);
    });
    const answer = parseAnswer(text);

    assert.deepEqual(
      [answer.statusCode, answer.headers[HEADER.CONNECTION], answer.body],
      [500, 'close', errorBody(answer, 'SERVER_ERROR', 'Server error')],
    );
    assert.ok(durationMs < DEFAULT_CLOSE_MS / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, EXPIRED_MESSAGE), []);
  });

  test('cuts at closeTimeout the connection of an upload that stalled: Node no longer enforces requestTimeout once the close has begun', async (t) => {
    const { fastify, gate } = await buildClosingApp(t, { closeTimeout: SHORT_CLOSE_TIMEOUT });
    const arrived = Promise.withResolvers();

    fastify.post(UPLOAD_URL, {
      onRequest: async () => {
        arrived.resolve(true);
      },
    }, async (request) => request.body);

    const port = await listen(fastify);
    const connection = await openRawConnection(port, { timeoutMs: STALLED_CLIENT_MS });

    await connection.write(toStalledUpload(UPLOAD_URL));
    await arrived.promise;
    gate.release();

    const { durationMs } = await timeIt(() => fastify.close());

    assert.equal(await connection.closed, '');
    assertNearDeadline(durationMs);
  });
});

describe('closing plugin: handlers still running', () => {
  test('waits for a handler whose client has left before the onClose of a plugin registered ahead of it runs, as that of the db plugin', async (t) => {
    const events = [];
    const fastify = await buildStandInApp(t, events);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();

    fastify.get(ITEMS_URL, async () => {
      started.resolve(true);
      await finish.promise;
      events.push(HANDLER_ENDED);

      return SERVED;
    });

    const port = await listen(fastify);
    const connection = await openRawConnection(port);

    await connection.write(toRawRequest(ITEMS_URL));
    await started.promise;
    connection.socket.destroy();
    await connection.closed;

    const closing = fastify.close();

    await sleep(SETTLE_MS);
    events.push(HANDLER_RELEASED);
    finish.resolve(true);
    await closing;

    assert.deepEqual(events, [HANDLER_RELEASED, HANDLER_ENDED, STAND_IN_CLOSED]);
  });

  test('waits for the work a handler does behind its reply once the answer is sent', async (t) => {
    const events = [];
    const fastify = await buildStandInApp(t, events);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();

    fastify.get(ITEMS_URL, async (request, reply) => {
      await reply.send(SERVED);
      started.resolve(true);
      await finish.promise;
      events.push(HANDLER_ENDED);
    });

    const answer = await sendRawRequest(await listen(fastify), toRawRequest(ITEMS_URL, { headers: ['Connection: close'] }));

    await started.promise;

    const closing = fastify.close();

    await sleep(SETTLE_MS);
    events.push(HANDLER_RELEASED);
    finish.resolve(true);
    await closing;

    assert.deepEqual(parseAnswer(answer).body, SERVED);
    assert.deepEqual(events, [HANDLER_RELEASED, HANDLER_ENDED, STAND_IN_CLOSED]);
  });

  test('does not wait for a handler that has returned its reply with a stream whose client left before the end', async (t) => {
    const { fastify, sink, gate } = await buildClosingApp(t);
    const stream = new PassThrough();

    fastify.get(ITEMS_URL, async (request, reply) => reply.send(stream));
    stream.write(ANSWER_START);

    const connection = await openRawConnection(await listen(fastify));

    await connection.write(toRawRequest(ITEMS_URL));
    await waitFor(() => connection.received.chunks.length > 0, 'the answer to begin');
    connection.socket.destroy();
    await once(stream, 'close');
    gate.release();

    const { durationMs } = await timeIt(() => fastify.close());

    assert.ok(durationMs < DEFAULT_CLOSE_MS / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, EXPIRED_MESSAGE), []);
  });

  test('gives up at closeTimeout on handlers that never end, one whose client has left and one whose connection it cuts, and names how many still run in a warn line', async (t) => {
    const { fastify, sink, gate } = await buildClosingApp(t, { closeTimeout: SHORT_CLOSE_TIMEOUT });
    const calls = declareNeverEnding(fastify, ITEMS_URL);
    const port = await listen(fastify);
    const [gone, kept] = await Promise.all([openRawConnection(port), openRawConnection(port)]);

    await Promise.all([gone, kept].map((connection) => connection.write(toRawRequest(ITEMS_URL))));
    await waitFor(() => calls.count === 2, 'both handlers to start');
    gone.socket.destroy();
    await gone.closed;
    gate.release();

    const { durationMs } = await timeIt(() => fastify.close());
    const lines = findLogLines(sink, EXPIRED_MESSAGE);

    assertNearDeadline(durationMs);
    assert.equal(await kept.closed, '');
    assert.deepEqual(lines.map((line) => [line.level, line.runningHandlers, line.closeTimeout]), [[LOG_LEVEL.WARN, 2, SHORT_CLOSE_TIMEOUT]]);
  });

  test('leaves the answers of the handlers as they were and counts none as running once it has settled: a value, a later answer of a synchronous handler, a throw, a rejection and a thenable taken up once', async (t) => {
    const { fastify, sink, gate } = await buildClosingApp(t);
    const thenable = {
      calls: 0,
      then(resolve) {
        this.calls += 1;
        resolve(SERVED);
      },
    };

    fastify.get('/value', () => SERVED);
    fastify.get('/later', (request, reply) => {
      setTimeout(() => reply.send(SERVED), 1);
    });
    fastify.get('/thrown', () => {
      throw new AppError(ERROR_CODE.BAD_REQUEST_ERROR);
    });
    fastify.get('/rejected', async () => {
      throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
    });
    fastify.get('/thenable', () => thenable);

    const responses = await Promise.all(['/value', '/later', '/thrown', '/rejected', '/thenable'].map((url) => fastify.inject(url)));

    gate.release();

    const { durationMs } = await timeIt(() => fastify.close());

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json().code ?? response.json()]), [
      [200, SERVED],
      [200, SERVED],
      [400, 'BAD_REQUEST_ERROR'],
      [404, 'NOT_FOUND_ERROR'],
      [200, SERVED],
    ]);
    assert.equal(thenable.calls, 1);
    assert.ok(durationMs < DEFAULT_CLOSE_MS / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, EXPIRED_MESSAGE), []);
  });
});

describe('closing plugin: its place among the plugins', () => {
  test('comes after CORS and before the origin check: a page of an allowed origin may read the 503, and a foreign origin gets it too, not the 403 of the check', async (t) => {
    const { fastify, gate } = await buildClosingApp(t);

    fastify.post(ITEMS_URL, async () => SERVED);

    const [allowedOrigin] = fastify.config.cors.allowedOrigins;
    const port = await listen(fastify);
    const closing = fastify.close();

    await gate.reached;

    const [allowed, foreign] = (await Promise.all([
      toRawRequest(LIVE_URL, { headers: [`Origin: ${allowedOrigin}`] }),
      toRawRequest(ITEMS_URL, { method: HTTP_METHOD.POST, headers: ['Origin: https://foreign.example', 'Content-Length: 0'] }),
    ].map((text) => sendRawRequest(port, text)))).map(parseAnswer);

    gate.release();
    await closing;

    assert.deepEqual([allowed.statusCode, allowed.headers['access-control-allow-origin']], [503, allowedOrigin]);
    assert.deepEqual([foreign.statusCode, foreign.body.code], [503, 'SERVICE_UNAVAILABLE_ERROR']);
  });
});
