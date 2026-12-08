import { markSessionsRevoked } from '#core/auth/registry.js';
import { defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_CLOSE_CODE } from '#enums/socket.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readTitles,
} from '#root/tests/helper/alert.js';
import { errorBody, successBody } from '#root/tests/helper/app.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import {
  buildOpenApp,
  countCalls,
  DEV_ENV,
  DONE_SCHEMA,
  issueFor,
  listOperations,
  readSpec,
} from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { openRawConnection, parseRawResponse, sendRawRequest } from '#root/tests/helper/socket.js';
import { openSocket, upgradeRaw } from '#root/tests/helper/websocket.js';
import { convertStringToMs, convertStringToSeconds, convertStringToWholeSeconds } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';
const HEAD_END = `${CRLF}${CRLF}`;
const LATIN1 = 'latin1';
const BASE64 = 'base64';
const SWITCHING_PROTOCOLS = 101;

const WEBSOCKET_VERSION = '13';
const WEBSOCKET_KEY_BYTES = 16;

const SOCKET_URL = '/api/v1/socket-probe';
const ROOMS_URL = `${SOCKET_URL}/rooms`;
const LATCHED_URL = `${SOCKET_URL}/latched`;
const REVOKING_URL = `${SOCKET_URL}/revoking`;
const BROKEN_URL = `${SOCKET_URL}/broken`;
const DOCUMENTED_URL = `${SOCKET_URL}/documented`;
const UNROUTED_URL = `${SOCKET_URL}/unrouted`;
const PLAIN_URL = '/socket-probe';

const OPENED_MESSAGE = 'A socket opened';
const CLOSED_MESSAGE = 'A socket closed';
const OPEN_FAILED_MESSAGE = 'A socket failed to open';
const CLOSE_EXPIRED_MESSAGE = 'The close cut the connections that had not ended in time';
const UPGRADE_FAILED_MESSAGE = 'websocket upgrade failed';
const SERVER_ERROR_TITLE = 'Server error (5xx)';

const PING = 'ping';
const NOTE_ID = 7;

const FOREIGN_ORIGIN = 'https://evil.test';
const SUBPROTOCOL = 'chat';
const H2C_SETTINGS = 'AAMAAABkAARAAAAAAAIAAAAA';
const UNKNOWN_KEYWORD = 'frobnicate';
const UNREADABLE_SEGMENT = '%zz';
const FILLER = 'x';

const DONE = Object.freeze({ isDone: true });

const ID_SCHEMA = createSchema({ properties: { id: { type: 'integer' } } }).response(HTTP_STATUS.OK, { data: ['id'] }).build();
const ROOM_SCHEMA = Object.freeze({ params: { type: 'object', properties: { room: { type: 'string' } } } });

// What a gate and the guards of a route let by, and AJV refuses once it compiles the body, at the first open.
const BROKEN_BODY = Object.freeze({
  type: 'object',
  properties: { title: { type: 'string', maxLength: 10 } },
  [UNKNOWN_KEYWORD]: true,
});

function pong() {
  return { id: NOTE_ID };
}

function answerDone(request, reply) {
  return reply.ok(DONE);
}

function definePing(schema = ID_SCHEMA) {
  return defineSocket({ messages: { [PING]: { schema, handler: pong } } });
}

function declareSocket(fastify, url, { handler = definePing(), ...options } = {}) {
  fastify.get(url, {
    ...options,
    websocket: true,
    security: { auth: true, rateLimit: fastify.config.rateLimit.routes.stream },
  }, handler);
}

// A plain route outside the API: what a socket route is not.
function declarePlain(fastify, calls) {
  fastify.get(PLAIN_URL, calls.handler);
  fastify.post(PLAIN_URL, calls.handler);
}

// Before the app is built, so before its close: node:test runs t.after hooks in the order they came, and the close of
// the app waits for every socket still open.
function trackPeers(t) {
  const cleanups = new Set();

  t.after(() => Promise.all([...cleanups].map((cleanup) => cleanup())));

  return cleanups;
}

// Redis says every session is alive and the database is down; the routes of a test are declared on the built app.
async function openProbeApp(t, { routes, ...sections } = {}) {
  const cleanups = trackPeers(t);
  const sink = createLogSink();
  const fastify = await buildOpenApp(t, { ...sections, logger: { level: 'info', stream: sink.stream } });

  declareSocket(fastify, SOCKET_URL);
  routes?.(fastify);
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return {
    fastify,
    sink,
    cleanups,
    port: fastify.server.address().port,
  };
}

function createDevice(userId = uuidv7()) {
  return { userId, sid: uuidv7() };
}

function authOf(app, device = createDevice()) {
  return issueFor(app.fastify, [], device).headers;
}

async function connect(app, { path = SOCKET_URL, device } = {}) {
  const client = openSocket(`ws://${LOOPBACK}:${app.port}${path}`, { headers: authOf(app, device) });

  app.cleanups.add(() => client.terminate());
  await client.opened;

  return client;
}

// A refusal resolves once the server has ended the connection; a live one is cut by the test.
async function upgrade(app, { path = SOCKET_URL, headers = authOf(app) } = {}) {
  const answer = await upgradeRaw(app.port, { path, headers });

  if (answer.statusCode === SWITCHING_PROTOCOLS) {
    app.cleanups.add(() => answer.destroy());
  }

  return answer;
}

function describeRefusal(answer) {
  return {
    statusCode: answer.statusCode,
    body: JSON.parse(answer.body),
    retryAfter: answer.headers[HEADER.RETRY_AFTER],
    challenge: answer.headers[HEADER.WWW_AUTHENTICATE],
    isEnded: answer.isEnded,
  };
}

function refusalOf(answer, code, message, { retryAfter, challenge } = {}) {
  return {
    statusCode: answer.statusCode,
    body: errorBody(answer, code, message),
    retryAfter,
    challenge,
    isEnded: true,
  };
}

function toRawRequest(method, headers, path = PLAIN_URL) {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);

  return [`${method} ${path} HTTP/1.1`, `Host: ${LOOPBACK}`, ...lines, '', ''].join(CRLF);
}

function toHandshake(path, headers) {
  return toRawRequest(HTTP_METHOD.GET, {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': WEBSOCKET_VERSION,
    'Sec-WebSocket-Key': randomBytes(WEBSOCKET_KEY_BYTES).toString(BASE64),
    ...headers,
  }, path);
}

// The answers of one connection in their order, each to the end its Content-Length gives: those it has read whole.
function readAnswers(text) {
  const headEnd = text.indexOf(HEAD_END);

  if (headEnd === -1) {
    return [];
  }

  const bodyStart = headEnd + HEAD_END.length;
  const answer = parseRawResponse(text.slice(0, bodyStart));
  const bodyEnd = bodyStart + Number(answer.headers[HEADER.CONTENT_LENGTH]);

  if (text.length < bodyEnd) {
    return [];
  }

  return [{ ...answer, body: text.slice(bodyStart, bodyEnd) }, ...readAnswers(text.slice(bodyEnd))];
}

function readReceivedAnswers(connection) {
  return readAnswers(Buffer.concat(connection.received.chunks).toString(LATIN1));
}

function countConnections(server) {
  return promisify(server.getConnections.bind(server))();
}

// Every connection of the server, cut before the close of the app: one the server left open would hold that close.
function trackServerSockets(app) {
  const sockets = new Set();

  app.fastify.server.on('connection', (socket) => sockets.add(socket));
  app.cleanups.add(() => sockets.forEach((socket) => socket.destroy()));

  return sockets;
}

function holdRequests() {
  const reached = Promise.withResolvers();
  const released = Promise.withResolvers();

  async function hold() {
    reached.resolve(true);
    await released.promise;
  }

  return { hold, reached: reached.promise, release: () => released.resolve(true) };
}

// A preClose hook after those of the app: once it is reached the plugin has given up its listener of upgrades, and the
// server listens until the test lets the close go on.
function holdClose(fastify) {
  const latch = holdRequests();

  fastify.addHook('preClose', latch.hold);

  return latch;
}

describe('websocket plugin: what is no upgrade of a socket route', () => {
  // Node hands a request to the listeners of "upgrade" by its headers alone, and ws answers one it cannot take itself.
  test('serves an h2c GET and a POST with Upgrade: websocket as the plain requests they are, where ws would answer its own 400 and 405', async (t) => {
    const calls = countCalls();
    const app = await openProbeApp(t, { routes: (fastify) => declarePlain(fastify, calls) });
    const texts = await Promise.all([
      toRawRequest(HTTP_METHOD.GET, { Connection: 'Upgrade, HTTP2-Settings, close', Upgrade: 'h2c', 'HTTP2-Settings': H2C_SETTINGS }),
      toRawRequest(HTTP_METHOD.POST, { Connection: 'Upgrade, close', Upgrade: 'websocket', 'Content-Length': 0 }),
    ].map((text) => sendRawRequest(app.port, text)));

    assert.deepEqual(texts.map((text) => pick(parseRawResponse(text), ['statusCode', 'body'])), [
      { statusCode: HTTP_STATUS.OK, body: JSON.stringify(DONE) },
      { statusCode: HTTP_STATUS.OK, body: JSON.stringify(DONE) },
    ]);
    assert.equal(calls.calls.count, 2);
  });

  test('answers an upgrade of a route that is no socket route with the 404 envelope and a FIN, without its handler, and a plain GET or HEAD of a socket route with the 404 envelope', async (t) => {
    const calls = countCalls();
    const app = await openProbeApp(t, { routes: (fastify) => declarePlain(fastify, calls) });
    const answer = await upgrade(app, { path: PLAIN_URL, headers: {} });
    const headers = authOf(app);
    const [get, head] = await Promise.all([HTTP_METHOD.GET, HTTP_METHOD.HEAD].map((method) => app.fastify.inject({ method, url: SOCKET_URL, headers })));

    assert.deepEqual(describeRefusal(answer), refusalOf(answer, ERROR_CODE.NOT_FOUND_ERROR, 'Not found'));
    assert.deepEqual([get.statusCode, get.json()], [HTTP_STATUS.NOT_FOUND, errorBody(get, ERROR_CODE.NOT_FOUND_ERROR, 'Not found')]);
    assert.deepEqual([head.statusCode, head.headers[HEADER.CONTENT_TYPE], head.body], [HTTP_STATUS.NOT_FOUND, get.headers[HEADER.CONTENT_TYPE], '']);
    assert.equal(calls.calls.count, 0);
    assert.deepEqual(findLogLines(app.sink, OPENED_MESSAGE), []);
  });
});

describe('websocket plugin: refusals before the 101', () => {
  test('refuses a socket past the caps of the hub: 429 with Retry-After past maxConnectionsPerUser, 503 with Retry-After past maxConnections, each an envelope and a FIN', async (t) => {
    const app = await openProbeApp(t, { realtime: { maxConnections: 2, maxConnectionsPerUser: 1 } });
    const first = createDevice();

    await connect(app, { device: first });

    const sameUser = await upgrade(app, { headers: authOf(app, createDevice(first.userId)) });

    await connect(app);

    const pastProcess = await upgrade(app);
    const { realtime, app: appConfig } = app.fastify.config;

    assert.deepEqual(describeRefusal(sameUser), refusalOf(sameUser, ERROR_CODE.RATE_LIMIT_ERROR, 'Rate limit exceeded', {
      retryAfter: String(convertStringToWholeSeconds(realtime.reconnectDelay)),
    }));
    assert.deepEqual(describeRefusal(pastProcess), refusalOf(pastProcess, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 'Service unavailable', {
      retryAfter: String(convertStringToSeconds(appConfig.unavailableRetryAfter)),
    }));
    assert.equal(app.fastify.realtime.countConnections(), 2);
  });

  test('refuses a session revoked after the check of its request and before the upgrade with the 401 envelope and the Bearer challenge: the socket never joins the hub', async (t) => {
    const app = await openProbeApp(t, {
      routes: (fastify) => declareSocket(fastify, REVOKING_URL, { preHandler: (request) => markSessionsRevoked([request.session.id]) }),
    });
    const answer = await upgrade(app, { path: REVOKING_URL });

    assert.deepEqual(describeRefusal(answer), refusalOf(answer, ERROR_CODE.SESSION_REVOKED, 'Session revoked', { challenge: 'Bearer' }));
    assert.equal(app.fastify.realtime.countConnections(), 0);
    assert.deepEqual(findLogLines(app.sink, OPENED_MESSAGE), []);
  });

  // ws would echo the first subprotocol asked for, and the page would take it as spoken.
  test('refuses an upgrade that asks for a subprotocol with the 400 envelope and a FIN, before the 101', async (t) => {
    const app = await openProbeApp(t);
    const answer = await upgrade(app, { headers: { ...authOf(app), [HEADER.SEC_WEBSOCKET_PROTOCOL]: SUBPROTOCOL } });

    assert.deepEqual(describeRefusal(answer), refusalOf(answer, ERROR_CODE.BAD_REQUEST_ERROR, 'Bad request'));
    assert.equal(app.fastify.realtime.countConnections(), 0);
  });

  // The closing plugin refuses what comes once the close has begun; one past its hook meets the closed hub, where ws
  // would answer its bare 503.
  test('answers an upgrade still in its hooks when fastify.close() begins with the 503 envelope, Retry-After and a FIN: the socket never joins, and the close ends once it has gone', async (t) => {
    const latch = holdRequests();
    const app = await openProbeApp(t, { routes: (fastify) => declareSocket(fastify, LATCHED_URL, { onRequest: latch.hold }) });
    const answering = upgrade(app, { path: LATCHED_URL });

    app.cleanups.add(() => latch.release());
    await latch.reached;

    const closing = app.fastify.close();

    await waitFor(() => app.fastify.realtime.isClosing(), 'the close to reach the hub');
    latch.release();

    const answer = await answering;

    await closing;

    assert.deepEqual(describeRefusal(answer), refusalOf(answer, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 'Service unavailable', {
      retryAfter: String(convertStringToSeconds(app.fastify.config.app.unavailableRetryAfter)),
    }));
    assert.deepEqual(findLogLines(app.sink, OPENED_MESSAGE), []);
  });

  // Node would hand it to the listeners of "upgrade", which the close has taken away, and drop it unanswered.
  test('answers an upgrade that comes once the close has begun as a plain request, with the 503 envelope of the closing plugin and a FIN', async (t) => {
    const gates = [];
    const app = await openProbeApp(t, { routes: (fastify) => gates.push(holdClose(fastify)) });
    const [gate] = gates;

    app.cleanups.add(() => gate.release());

    const closing = app.fastify.close();

    await gate.reached;

    const answer = await upgrade(app);

    gate.release();
    await closing;

    assert.deepEqual(describeRefusal(answer), refusalOf(answer, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 'Service unavailable', {
      retryAfter: String(convertStringToSeconds(app.fastify.config.app.unavailableRetryAfter)),
    }));
    assert.equal(app.fastify.server.listenerCount('upgrade'), 0);
  });

  // The plugin marks an upgrade in its onRequest hook, and its onResponse destroys the socket of a refusal: a refusal
  // that came first would leave the socket to outlive its client and hold the close of the app for good.
  test('ends with a FIN each upgrade a hook after it refuses, and the server holds no connection of theirs: no token, a foreign Origin, a path no route takes', async (t) => {
    const app = await openProbeApp(t);
    const answers = await Promise.all([
      upgrade(app, { headers: {} }),
      upgrade(app, { headers: { ...authOf(app), origin: FOREIGN_ORIGIN } }),
      upgrade(app, { path: UNROUTED_URL }),
    ]);

    assert.deepEqual(answers.map((answer) => [answer.statusCode, JSON.parse(answer.body).code, answer.isEnded]), [
      [HTTP_STATUS.UNAUTHORIZED, ERROR_CODE.AUTHENTICATION_ERROR, true],
      [HTTP_STATUS.FORBIDDEN, ERROR_CODE.ORIGIN_ERROR, true],
      [HTTP_STATUS.NOT_FOUND, ERROR_CODE.NOT_FOUND_ERROR, true],
    ]);
    assert.ok(await waitFor(async () => (await countConnections(app.fastify.server)) === 0, 'the server to let the refused connections go'));
  });

  // The router answers them before any hook, so the onResponse hook of the plugin, which ends the socket of a refusal,
  // never runs for them.
  test('ends with a FIN an upgrade the router answers before any hook, a URL it cannot read and a param past maxParamLength: the server holds none of their connections, and its close waits for none', async (t) => {
    const app = await openProbeApp(t, { routes: (fastify) => declareSocket(fastify, `${ROOMS_URL}/:room`, { schema: ROOM_SCHEMA }) });
    const longParam = FILLER.repeat(app.fastify.config.app.maxParamLength + 1);

    trackServerSockets(app);

    const answers = await Promise.all([`${SOCKET_URL}/${UNREADABLE_SEGMENT}`, `${ROOMS_URL}/${longParam}`].map((path) => upgrade(app, { path })));

    assert.deepEqual(answers.map((answer) => [JSON.parse(answer.body).code, answer.isEnded]), answers.map(() => [ERROR_CODE.BAD_REQUEST_ERROR, true]));
    assert.ok(await waitFor(async () => (await countConnections(app.fastify.server)) === 0, 'the server to let the answered connections go'));

    const { durationMs } = await timeIt(() => app.fastify.close());

    assert.ok(durationMs < convertStringToMs(app.fastify.config.app.closeTimeout) / 2, `the close took ${durationMs} ms`);
  });

  // Node would hand the upgrade on while the answer to the request before it still holds the socket, which the plugin
  // cannot take then: nothing would answer, and the socket would hold the close of the app for good.
  test('serves an upgrade sent behind a request still answered on its connection as a plain request after that answer: two envelopes in order, the connection goes with its client, and the close waits for nothing', async (t) => {
    const app = await openProbeApp(t, {
      routes: (fastify) => fastify.get(DOCUMENTED_URL, { schema: DONE_SCHEMA, security: { auth: false } }, answerDone),
    });

    trackServerSockets(app);

    const connection = await openRawConnection(app.port);

    app.cleanups.add(() => connection.socket.destroy());
    await connection.write(`${toRawRequest(HTTP_METHOD.GET, {}, DOCUMENTED_URL)}${toHandshake(SOCKET_URL, authOf(app))}`);

    const [first, second] = await waitFor(() => {
      const answers = readReceivedAnswers(connection);

      return answers.length === 2 && answers;
    }, 'both answers');

    connection.socket.destroy();

    assert.deepEqual([first.statusCode, JSON.parse(first.body)], [HTTP_STATUS.OK, successBody(first, DONE)]);
    assert.deepEqual([second.statusCode, JSON.parse(second.body)], [HTTP_STATUS.NOT_FOUND, errorBody(second, ERROR_CODE.NOT_FOUND_ERROR, 'Not found')]);
    assert.deepEqual([findLogLines(app.sink, UPGRADE_FAILED_MESSAGE), findLogLines(app.sink, OPENED_MESSAGE)], [[], []]);
    assert.ok(await waitFor(async () => (await countConnections(app.fastify.server)) === 0, 'the server to let the connection go'));

    const { durationMs } = await timeIt(() => app.fastify.close());

    assert.ok(durationMs < convertStringToMs(app.fastify.config.app.closeTimeout) / 2, `the close took ${durationMs} ms`);
  });
});

describe('websocket plugin: the sockets it serves', () => {
  test('closes with 1011 SERVER_ERROR a socket whose handler throws on the open, as when AJV refuses a message schema at compile: an error line and an alert, and the socket never joins the hub', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const app = await openProbeApp(t, {
      env: receiver.env.webhook,
      alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE },
      routes: (fastify) => declareSocket(fastify, BROKEN_URL, { handler: definePing({ ...ID_SCHEMA, body: BROKEN_BODY }) }),
    });
    const client = openSocket(`ws://${LOOPBACK}:${app.port}${BROKEN_URL}`, { headers: authOf(app) });

    app.cleanups.add(() => client.terminate());

    const closed = await client.closed;

    await waitFor(() => receiver.requests.length > 0, 'the alert of the failed open');

    const [failed, ...others] = findLogLines(app.sink, OPEN_FAILED_MESSAGE);

    assert.deepEqual(closed, { code: SOCKET_CLOSE_CODE.INTERNAL_ERROR, reason: ERROR_CODE.SERVER_ERROR, wasClean: true });
    assert.deepEqual([failed.level, others], [LOG_LEVEL.ERROR, []]);
    assert.match(failed.err.message, new RegExp(UNKNOWN_KEYWORD));
    assert.deepEqual(readTitles(receiver), [SERVER_ERROR_TITLE]);
    assert.deepEqual([findLogLines(app.sink, OPENED_MESSAGE), app.fastify.realtime.countConnections()], [[], 0]);
  });

  test('leaves a socket route out of the API docs, beside a plain route under the same path', async (t) => {
    const calls = countCalls();
    const app = await openProbeApp(t, {
      env: DEV_ENV,
      routes: (fastify) => fastify.get(DOCUMENTED_URL, { schema: DONE_SCHEMA, security: { auth: false } }, calls.handler),
    });
    const response = await readSpec(app.fastify);

    assert.equal(response.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(listOperations(response.json().paths, SOCKET_URL).map(([name]) => name), [`${HTTP_METHOD.GET} ${DOCUMENTED_URL}`]);
  });

  // The preClose of the plugin itself sends a close without a code, 1005: the hub sends 1001 and waits for the socket.
  test('leaves the close of the sockets to the hub: fastify.close() sends a live socket 1001 SERVICE_UNAVAILABLE_ERROR and resolves once it has closed, without waiting out realtime.closeTimeout', async (t) => {
    const app = await openProbeApp(t);
    const client = await connect(app);
    const { durationMs } = await timeIt(() => app.fastify.close());
    const [closedLine, ...others] = findLogLines(app.sink, CLOSED_MESSAGE);

    assert.deepEqual(await client.closed, { code: SOCKET_CLOSE_CODE.GOING_AWAY, reason: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, wasClean: true });
    assert.deepEqual([omit(closedLine.realtime, ['durationMs']), others], [{
      code: SOCKET_CLOSE_CODE.GOING_AWAY,
      reason: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR,
      isClosedByServer: true,
      messageCount: 0,
    }, []]);
    assert.deepEqual([app.fastify.websocketServer.clients.size, findLogLines(app.sink, CLOSE_EXPIRED_MESSAGE)], [0, []]);
    assert.ok(durationMs < convertStringToMs(app.fastify.config.app.closeTimeout) / 2, `the close took ${durationMs} ms`);
  });
});
