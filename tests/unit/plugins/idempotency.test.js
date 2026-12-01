import { AppError } from '#core/error/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { SCOPE } from '#enums/scope.js';
import {
  buildTestApp,
  errorBody,
  readRequestId,
  successBody,
} from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { CAPTCHA_TEST_ENV, CAPTCHA_TEST_TOKEN, createSiteverifyReceiver } from '#root/tests/helper/captcha.js';
import { issueFor } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { createFakeRedis, toRespBulk } from '#root/tests/helper/redis.js';
import { ALIVE_MARK, buildDownApp, connectAppRedis } from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

const ITEMS_URL = '/idempotency/items';
const SCOPED_URL = '/idempotency/scoped';
const FAILING_URL = '/idempotency/failing';
const REFUSING_URL = '/idempotency/refusing';
const SLOW_URL = '/idempotency/slow';
const LARGE_URL = '/idempotency/large';
const DELAYED_URL = '/idempotency/delayed';
const FALLBACK_URL = '/idempotency/fallback';
const CAPTCHA_URL = '/idempotency/captcha';
const RANDOM_URL = '/idempotency/random';
const EMPTY_URL = '/idempotency/empty';
const SILENT_URL = '/idempotency/silent';
const HEADERS_URL = '/idempotency/headers';
const HIJACKED_URL = '/idempotency/hijacked';
const LIMITED_URL = '/idempotency/limited';

const KEY = '0b9f7c1e-2d4a-4f6b-8c3e-5a7d9e1f2b4c';
const DELAYED_KEY = '6e2d8b4f-1a3c-4e5d-9b7a-0c2e4f6a8b1d';
const ANOTHER_TOKEN = '03AFcWeA4another-token_of.the~receiver';
const GZIP = 'gzip';
const LOOPBACK = '127.0.0.1';
const NAMESPACE = 'idempotency:';

// inject() comes from loopback, an internal request the limiter never counts: a proxy that names a client makes it count.
const CLIENT = Object.freeze({ [HEADER.X_FORWARDED_FOR]: '8.8.8.8' });

// Above the size @fastify/compress streams rather than compresses at once (4 KiB, 8 KiB on two cores), under answerMaxBytes.
const LARGE_TEXT = 'abcdefgh'.repeat(1500);

// Random text gzip barely shrinks: its stream is still going when the client cuts it.
const RANDOM_TEXT = randomBytes(96 * 1024).toString('base64');
const RANDOM_ANSWER_MAX_BYTES = 512 * 1024;

const BAD_REQUEST = Object.freeze({ code: ERROR_CODE.BAD_REQUEST_ERROR, message: 'Bad request' });
const IN_PROGRESS = Object.freeze({ code: ERROR_CODE.REQUEST_IN_PROGRESS, message: 'Request in progress' });
const REUSED = Object.freeze({ code: ERROR_CODE.IDEMPOTENCY_KEY_REUSED, message: 'Idempotency key belongs to another request' });
const NO_CHANGES = Object.freeze({ code: ERROR_CODE.NO_CHANGES, message: 'No changes' });

const REPLAYED_MESSAGE = 'Idempotent request replayed';
const CLAIM_FAILED_MESSAGE = 'Idempotency key could not be claimed in Redis: the process holds it';
const PAST_SEND_MESSAGE = 'Idempotent answer went out past onSend and was not kept: its retry runs again';

const CUT_RETRIES = 20;
const SETTLE_MS = 200;
const DELAY_MS = 30;

const ITEM_BODY = Object.freeze({ name: 'Anna' });
const ITEM_SCHEMA = Object.freeze({
  body: {
    type: 'object',
    properties: { name: { type: 'string', maxLength: 20 } },
    required: ['name'],
    additionalProperties: false,
  },
});

// The validator drops a header such a schema does not name.
const CLOSED_HEADERS_SCHEMA = Object.freeze({
  headers: {
    type: 'object',
    properties: { 'x-thing': { type: 'string', maxLength: 10 } },
    additionalProperties: false,
  },
});

const GUARDED = Object.freeze({ auth: true, idempotency: true });

function createLatch() {
  const { promise, resolve } = Promise.withResolvers();

  return { promise, open: () => resolve(true) };
}

function countCall(state, request) {
  state.calls.push(request.routeOptions.url);

  return state.calls.length;
}

async function createItem(state, request, reply) {
  return reply.created({ number: countCall(state, request), name: request.body?.name ?? null });
}

async function failOnce(state, request, reply) {
  if (countCall(state, request) === 1) {
    throw new Error('The first run fails after its work');
  }

  return reply.created({ number: state.calls.length });
}

async function refuse(state, request) {
  countCall(state, request);

  throw new AppError(ERROR_CODE.NO_CHANGES);
}

async function createSlowly(state, request, reply) {
  const number = countCall(state, request);

  await state.latch.promise;

  return reply.created({ number });
}

async function createLarge(state, request, reply) {
  countCall(state, request);

  return reply.ok({ text: LARGE_TEXT });
}

async function createRandom(state, request, reply) {
  countCall(state, request);

  return reply.ok({ text: RANDOM_TEXT });
}

async function failForFallback(state, request) {
  countCall(state, request);

  throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
}

async function answerNothing(state, request, reply) {
  countCall(state, request);

  return reply.noContent();
}

// Does not return the reply: while an onSend hook keeps the answer waiting, Fastify would send what the handler resolves
// with as a second answer.
async function createWithoutReturn(state, request, reply) {
  reply.created({ number: countCall(state, request) });
}

function writeHijacked(state, request, reply) {
  const number = countCall(state, request);

  reply.hijack();
  reply.raw.writeHead(201, { [HEADER.CONTENT_TYPE]: 'application/json' });
  reply.raw.end(JSON.stringify({ status: 'success', data: { number } }));
}

function delaySend(request, reply, payload, done) {
  setTimeout(() => done(null, payload), DELAY_MS);
}

function failNowhere() {
  return '';
}

function listRoutes() {
  return [
    [ITEMS_URL, { schema: ITEM_SCHEMA, security: GUARDED }, createItem],
    [SCOPED_URL, { schema: ITEM_SCHEMA, security: { ...GUARDED, scopes: [SCOPE.GROUPS_MANAGE] } }, createItem],
    [FAILING_URL, { security: GUARDED }, failOnce],
    [REFUSING_URL, { security: GUARDED }, refuse],
    [SLOW_URL, { security: GUARDED }, createSlowly],
    [LARGE_URL, { security: GUARDED }, createLarge],
    [DELAYED_URL, { security: GUARDED, onSend: delaySend }, createItem],
    [RANDOM_URL, { security: GUARDED }, createRandom],
    [FALLBACK_URL, { security: GUARDED, config: { failureLocation: failNowhere } }, failForFallback],
    [EMPTY_URL, { security: GUARDED }, answerNothing],
    [SILENT_URL, { security: GUARDED }, createWithoutReturn],
    [HEADERS_URL, { schema: CLOSED_HEADERS_SCHEMA, security: GUARDED }, createItem],
    [HIJACKED_URL, { security: GUARDED }, writeHijacked],
    [LIMITED_URL, { security: { ...GUARDED, rateLimit: { max: 1, window: '1m' } } }, createItem],
  ];
}

function answerSessionMarks([name]) {
  return name === 'get'
    ? toRespBulk(ALIVE_MARK)
    : null;
}

function countKeyClaims(redis) {
  return redis.commands.filter(([name, key]) => name === 'set' && key.includes(NAMESPACE)).length;
}

// Redis answers the marks of sessions and refuses every other command: tokens pass, and the guard keeps its keys in the
// memory of the process, as it does while Redis is away.
async function openGuardedApp(t, { env = {}, ...sections } = {}) {
  const sink = createLogSink();
  const state = { calls: [], latch: createLatch() };
  const redis = await createFakeRedis(t, answerSessionMarks);
  const fastify = await buildDownApp(t, {
    ...sections,
    env: { APP_REDIS_HOST: LOOPBACK, APP_REDIS_PORT: String(redis.port), ...env },
    logger: { level: 'info', stream: sink.stream },
  });

  listRoutes().forEach(([url, options, handler]) => fastify.post(url, options, handler.bind(null, state)));
  await connectAppRedis(fastify);

  const { headers } = issueFor(fastify, [SCOPE.GROUPS_MANAGE]);

  function send(url, { key = KEY, body = ITEM_BODY, extra = {} } = {}) {
    return fastify.inject({
      method: 'POST',
      url,
      payload: body,
      headers: { ...headers, ...(key === null ? {} : { [HEADER.IDEMPOTENCY_KEY]: key }), ...extra },
    });
  }

  return {
    fastify,
    sink,
    state,
    redis,
    headers,
    send,
  };
}

function readAnswer(response) {
  return { statusCode: response.statusCode, body: response.json() };
}

describe('idempotency plugin', () => {
  test('a guarded route without the key runs as it would without the guard', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const responses = await mapSeries([1, 2], () => send(ITEMS_URL, { key: null }));

    assert.deepEqual(responses.map((response) => readAnswer(response)), [
      { statusCode: 201, body: successBody(responses[0], { number: 1, name: 'Anna' }) },
      { statusCode: 201, body: successBody(responses[1], { number: 2, name: 'Anna' }) },
    ]);
    assert.equal(state.calls.length, 2);
  });

  test('a malformed key is 400 BAD_REQUEST_ERROR behind the limiter, auth and the scopes, and before the body and the handler', async (t) => {
    const { fastify, send, state } = await openGuardedApp(t);
    const malformed = ['', 'a b', `${KEY}, ${KEY}`, 'ключ', 'k'.repeat(256)];
    const responses = await mapSeries(malformed, (key) => send(ITEMS_URL, { key }));
    const oversized = await send(ITEMS_URL, { key: 'a b', body: { name: 'x'.repeat(20_000) } });
    const guest = await fastify.inject({
      method: 'POST', url: ITEMS_URL, payload: ITEM_BODY, headers: { [HEADER.IDEMPOTENCY_KEY]: 'a b' },
    });
    const reader = await fastify.inject({
      method: 'POST',
      url: SCOPED_URL,
      payload: ITEM_BODY,
      headers: { ...issueFor(fastify, [SCOPE.GROUPS_READ]).headers, [HEADER.IDEMPOTENCY_KEY]: 'a b' },
    });
    const limited = await mapSeries([1, 2], () => send(LIMITED_URL, { key: 'a b', extra: CLIENT }));

    responses.forEach((response, index) => assert.deepEqual(readAnswer(response), { statusCode: 400, body: errorBody(response, BAD_REQUEST.code, BAD_REQUEST.message) }, String(index)));
    assert.deepEqual(readAnswer(oversized), { statusCode: 400, body: errorBody(oversized, BAD_REQUEST.code, BAD_REQUEST.message) });
    assert.deepEqual([guest.statusCode, reader.statusCode, ...limited.map((response) => response.statusCode)], [401, 403, 400, 429]);
    assert.equal(state.calls.length, 0);
  });

  test('a retry gets the first answer while the handler ran once, with the id of its own request in meta and X-Request-Id, and a line with the id of the first', async (t) => {
    const {
      send, state, sink, redis,
    } = await openGuardedApp(t);
    const [first, retry] = await mapSeries([1, 2], () => send(ITEMS_URL));

    assert.deepEqual(readAnswer(first), { statusCode: 201, body: successBody(first, { number: 1, name: 'Anna' }) });
    assert.deepEqual(readAnswer(retry), { statusCode: 201, body: successBody(retry, { number: 1, name: 'Anna' }) });
    assert.notEqual(readRequestId(retry), readRequestId(first));
    assert.equal(retry.headers['content-type'], first.headers['content-type']);
    assert.equal(retry.headers['cache-control'], 'no-store');
    assert.equal(state.calls.length, 1);
    assert.deepEqual(findLogLines(sink, REPLAYED_MESSAGE).map((line) => [line.level, line.idempotency, line.requestId]), [
      [LOG_LEVEL.INFO, { firstRequestId: readRequestId(first) }, readRequestId(retry)],
    ]);
    assert.equal(findLogLines(sink, CLAIM_FAILED_MESSAGE).length, 1);
    assert.equal(countKeyClaims(redis), 1);
  });

  test('a retry while the first run works is 409 REQUEST_IN_PROGRESS with Retry-After, and gets the answer once the first has it', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const pending = send(SLOW_URL);

    await waitFor(() => state.calls.length === 1, 'the first run in the handler');

    const meanwhile = await send(SLOW_URL);

    state.latch.open();

    const first = await pending;
    const after = await send(SLOW_URL);

    assert.deepEqual(readAnswer(meanwhile), { statusCode: 409, body: errorBody(meanwhile, IN_PROGRESS.code, IN_PROGRESS.message) });
    assert.equal(meanwhile.headers[HEADER.RETRY_AFTER], '1');
    assert.deepEqual(readAnswer(after), { statusCode: 201, body: successBody(after, readAnswer(first).body.data) });
    assert.equal(state.calls.length, 1);
  });

  test('of two requests with one key that come at the same moment, one runs and the other is 409 REQUEST_IN_PROGRESS', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const requests = [send(SLOW_URL), send(SLOW_URL)];

    // The run waits on the latch, so the first answer to come is the refusal of the other request.
    const refused = await Promise.race(requests);

    state.latch.open();

    const statuses = (await Promise.all(requests)).map((response) => response.statusCode).toSorted();
    const after = await send(SLOW_URL);

    assert.deepEqual(readAnswer(refused), { statusCode: 409, body: errorBody(refused, IN_PROGRESS.code, IN_PROGRESS.message) });
    assert.deepEqual(statuses, [201, 409]);
    assert.deepEqual(after.json().data, { number: 1 });
    assert.equal(state.calls.length, 1);
  });

  test('the key with another body or on another route is 409 IDEMPOTENCY_KEY_REUSED, and the handler does not run for it', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const first = await send(ITEMS_URL);
    const other = await send(ITEMS_URL, { body: { name: 'Bohdan' } });
    const elsewhere = await send(SCOPED_URL);

    assert.equal(first.statusCode, 201);
    [other, elsewhere].forEach((response) => {
      assert.deepEqual(readAnswer(response), { statusCode: 409, body: errorBody(response, REUSED.code, REUSED.message) });
    });
    assert.equal(state.calls.length, 1);
  });

  test('a 5xx lets the retry run the handler again, and a refusal the handler decided is replayed', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const refusalKey = uuidv7();
    const [failed, retried] = await mapSeries([1, 2], () => send(FAILING_URL, { body: {} }));
    const [refused, replayed] = await mapSeries([1, 2], () => send(REFUSING_URL, { key: refusalKey, body: {} }));

    assert.deepEqual([failed.statusCode, retried.statusCode], [500, 201]);
    [refused, replayed].forEach((response) => {
      assert.deepEqual(readAnswer(response), { statusCode: 409, body: errorBody(response, NO_CHANGES.code, NO_CHANGES.message) });
    });
    assert.deepEqual(state.calls, [FAILING_URL, FAILING_URL, REFUSING_URL]);
  });

  test('a 204 is replayed without a body, and the answer of a handler that does not return the reply goes out whole', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const empty = await mapSeries([1, 2], () => send(EMPTY_URL, { body: {} }));
    const silent = await mapSeries([1, 2], () => send(SILENT_URL, { key: DELAYED_KEY, body: {} }));

    empty.forEach((response) => {
      assert.deepEqual([response.statusCode, response.body, response.headers[HEADER.CONTENT_TYPE]], [204, '', undefined]);
    });
    silent.forEach((response) => assert.deepEqual(readAnswer(response), { statusCode: 201, body: successBody(response, { number: 2 }) }));
    assert.deepEqual(state.calls, [EMPTY_URL, SILENT_URL]);
  });

  test('a replay goes out compressed as the first answer did, and an onSend of the route that waits does not let the handler run', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const gzip = { [HEADER.ACCEPT_ENCODING]: GZIP };
    const [first, retry] = await mapSeries([1, 2], () => send(LARGE_URL, { body: {}, extra: gzip }));
    const delayed = await mapSeries([1, 2], () => send(DELAYED_URL, { key: DELAYED_KEY }));

    [first, retry].forEach((response) => {
      const body = JSON.parse(gunzipSync(response.rawPayload).toString());

      assert.equal(response.headers[HEADER.CONTENT_ENCODING], GZIP);
      assert.deepEqual(body, successBody(response, { text: LARGE_TEXT }));
    });
    assert.deepEqual(delayed.map((response) => response.json().data), [{ number: 2, name: 'Anna' }, { number: 2, name: 'Anna' }]);
    assert.deepEqual(state.calls, [LARGE_URL, DELAYED_URL]);
  });

  test('a client that cuts a replay streamed through compression never makes the handler run again', async (t) => {
    const {
      fastify, send, state, headers,
    } = await openGuardedApp(t, { idempotency: { answerMaxBytes: RANDOM_ANSWER_MAX_BYTES } });

    assert.equal((await send(RANDOM_URL, { body: {} })).statusCode, 200);
    await fastify.listen({ port: 0, host: LOOPBACK });

    const { port } = fastify.server.address();

    await mapSeries(Array.from({ length: CUT_RETRIES }), async () => {
      const outgoing = httpRequest({
        host: LOOPBACK,
        port,
        method: 'POST',
        path: RANDOM_URL,
        headers: {
          ...headers,
          [HEADER.CONTENT_TYPE]: 'application/json',
          [HEADER.ACCEPT_ENCODING]: GZIP,
          [HEADER.IDEMPOTENCY_KEY]: KEY,
        },
      });

      outgoing.on('error', () => {});
      outgoing.end('{}');

      const [incoming] = await once(outgoing, 'response');

      incoming.on('error', () => {});
      outgoing.destroy();
    });
    await sleep(SETTLE_MS);

    assert.deepEqual(state.calls, [RANDOM_URL]);
  });

  test('the key is read before the schema of the headers runs, which drops a header it does not name', async (t) => {
    const { send, state } = await openGuardedApp(t);
    const [first, retry] = await mapSeries([1, 2], () => send(HEADERS_URL));

    assert.deepEqual(retry.json().data, first.json().data);
    assert.deepEqual(state.calls, [HEADERS_URL]);
  });

  test('an answer that goes past onSend, of the error handler or of a hijacked reply, releases the key with a warning, so the retry runs', async (t) => {
    const { send, state, sink } = await openGuardedApp(t);
    const fallback = await mapSeries([1, 2], () => send(FALLBACK_URL, { body: {} }));
    const hijacked = await mapSeries([1, 2], () => send(HIJACKED_URL, { key: DELAYED_KEY, body: {} }));

    assert.deepEqual([...fallback, ...hijacked].map((response) => response.statusCode), [404, 404, 201, 201]);
    assert.deepEqual(state.calls, [FALLBACK_URL, FALLBACK_URL, HIJACKED_URL, HIJACKED_URL]);
    assert.equal(findLogLines(sink, PAST_SEND_MESSAGE).length, 4);
  });

  test('a malformed key on a route with a captcha spends no check, and a retry with a new token gets the first answer', async (t) => {
    const siteverify = await createSiteverifyReceiver(t);
    const { fastify, send, state } = await openGuardedApp(t, { env: CAPTCHA_TEST_ENV, ...siteverify.config });
    const security = { ...GUARDED, captcha: CAPTCHA_ACTION.PHONE_CODE };

    fastify.post(CAPTCHA_URL, { schema: ITEM_SCHEMA, security }, createItem.bind(null, state));

    const malformed = await send(CAPTCHA_URL, { key: 'a b', extra: { [HEADER.X_CAPTCHA_TOKEN]: CAPTCHA_TEST_TOKEN } });
    const [first, retry] = await mapSeries([CAPTCHA_TEST_TOKEN, ANOTHER_TOKEN], (token) => send(CAPTCHA_URL, { extra: { [HEADER.X_CAPTCHA_TOKEN]: token } }));

    assert.equal(malformed.statusCode, 400);
    assert.deepEqual([first.statusCode, retry.statusCode], [201, 201]);
    assert.deepEqual(retry.json().data, first.json().data);
    assert.equal(siteverify.findChecks().length, 2);
    assert.deepEqual(state.calls, [CAPTCHA_URL]);
  });

  test('the app does not start with a lease within twice db.transactionTimeout, and starts with one above', async (t) => {
    const app = await buildTestApp({ idempotency: { lease: '21s' } });

    t.after(() => app.close());

    await assert.rejects(buildTestApp({ idempotency: { lease: '20s' } }), /lease to be above twice db\.transactionTimeout/);
    assert.equal(app.config.idempotency.lease, '21s');
  });
});
