import { markSessionsRevoked } from '#core/auth/registry.js';
import { createContext, getContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { admitSocket, defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { SOCKET_DECORATOR } from '#core/schema/route.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_CLOSE_CODE, SOCKET_FRAME_TYPE } from '#enums/socket.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readTitles,
} from '#root/tests/helper/alert.js';
import { waitFor } from '#root/tests/helper/async.js';
import { buildOpenApp, issueFor } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { runInApp } from '#root/tests/helper/session.js';
import {
  encodeClientFrame,
  OPCODE,
  openSocket,
  upgradeRaw,
} from '#root/tests/helper/websocket.js';
import { convertStringToWholeSeconds } from '#utils/date.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, test } from 'node:test';

const LOOPBACK = '127.0.0.1';

const SOCKET_URL = '/api/v1/socket-test';
const ROOM_URL = `${SOCKET_URL}/:room`;
const BROKEN_URL = '/api/v1/socket-test-broken';
const NOTES_URL = '/api/v1/socket-test-notes';

const OPENED_MESSAGE = 'A socket opened';
const CLOSED_MESSAGE = 'A socket closed';
const REQUEST_FAILED_MESSAGE = 'Request failed';
const SERVER_ERROR_TITLE = 'Server error (5xx)';

const REQUEST_ID_VERSION = 7;

const NOTE_SOURCE = Object.freeze({
  properties: {
    id: { type: 'integer' },
    title: { type: 'string', minLength: 1, maxLength: 20 },
    count: { type: 'integer', minimum: 1 },
    secret: { type: 'string' },
  },
});

// One schema for a message and for a route: the body checks the data, the 200 cuts what goes out.
const NOTE_SCHEMA = createSchema(NOTE_SOURCE)
  .body(['title', 'count'], { required: ['title'] })
  .response(HTTP_STATUS.OK, { data: ['id', 'title'] })
  .build();
const ID_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['id'] }).build();
const SAVED_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['id', 'title'] }).build();
const BARE_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK).build();
const ROOM_SCHEMA = Object.freeze({ params: { type: 'object', properties: { room: { type: 'string' } } } });

const NOTE_ADD = 'note.add';
const NOTE_SAVED = 'note.saved';
const PING = 'ping';
const SLOW = 'slow';
const FAST = 'fast';
const FAIL = 'fail';
const UNKNOWN = 'note.unknown';
const ON_CLOSE = 'onClose';

const NOTE_ID = 7;
const SECRET = 'never sent';

const PEER_CLOSE = Object.freeze({ code: 4000, reason: 'page left' });

function pong() {
  return { id: NOTE_ID, secret: SECRET };
}

function pingMessage() {
  return { schema: ID_SCHEMA, handler: pong };
}

// Before the app is built, so before its close: node:test runs t.after hooks in the order they came, and the close of
// the app waits for every socket still open.
function trackClients(t) {
  const clients = new Set();

  t.after(() => Promise.all([...clients].map((client) => client.terminate())));

  return clients;
}

// Redis says every session is alive and the database is down; each socket route is declared on the built app, with the
// schema "schemas" gives its url.
async function openSocketApp(t, sockets, { routes, schemas = {}, ...sections } = {}) {
  const clients = trackClients(t);
  const sink = createLogSink();
  const fastify = await buildOpenApp(t, { ...sections, logger: { level: 'info', stream: sink.stream } });
  const security = { auth: true, rateLimit: fastify.config.rateLimit.routes.stream };

  Object.entries(sockets).forEach(([url, definition]) => fastify.get(url, { websocket: true, security, schema: schemas[url] }, defineSocket(definition)));
  routes?.(fastify);
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return {
    fastify,
    sink,
    clients,
    port: fastify.server.address().port,
  };
}

async function openAlertedApp(t, sockets) {
  const receiver = await createAlertReceiver(t, accept);
  const app = await openSocketApp(t, sockets, {
    env: receiver.env.webhook,
    alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE },
  });

  return { ...app, receiver };
}

function createDevice() {
  return { userId: uuidv7(), sid: uuidv7() };
}

function connectAt(app, path, device = createDevice()) {
  const client = openSocket(`ws://${LOOPBACK}:${app.port}${path}`, { headers: issueFor(app.fastify, [], device).headers });

  app.clients.add(client);

  return client;
}

async function connect(app, { path = SOCKET_URL, device } = {}) {
  const client = connectAt(app, path, device);

  await client.opened;

  return client;
}

// A peer that writes its frames by hand: what it writes at once reaches the server in one read.
async function connectRaw(app, device) {
  const peer = await upgradeRaw(app.port, { path: SOCKET_URL, headers: issueFor(app.fastify, [], device).headers });

  app.clients.add({ terminate: () => peer.destroy() });

  return peer;
}

function listCallsOf(calls, userId) {
  return calls.filter((call) => call[1] === userId).map(([name]) => name);
}

// The socket on the side of the server: a listener a test puts on it runs after those of the kit.
function findServerSocket(fastify) {
  return waitFor(() => [...fastify.websocketServer.clients].at(-1), 'the socket on the side of the server');
}

function hasId(id) {
  return (frame) => frame.id === id;
}

function replyOf(type, id, data) {
  return {
    type,
    id,
    status: 'success',
    data,
  };
}

function pushOf(type, data) {
  return { type, status: 'success', data };
}

function errorFrameOf(id, code, message, data) {
  return {
    type: SOCKET_FRAME_TYPE.ERROR,
    ...(id !== undefined && { id }),
    status: 'error',
    code,
    message,
    ...(data !== undefined && { data }),
  };
}

// An error frame carries the id of the request of the upgrade, as an error body carries the id of its request.
function readFrameRequestId(frame) {
  const { requestId } = frame.meta;

  assert.deepEqual(frame.meta, { requestId });
  assert.equal(uuidVersion(requestId), REQUEST_ID_VERSION);

  return requestId;
}

function describeFailureLines(sink) {
  return findLogLines(sink, REQUEST_FAILED_MESSAGE).map((line) => [line.level, pick(line.err, ['type', 'message'])]);
}

function createSignedRequest(userId = uuidv7()) {
  return { user: { id: userId, scopes: [] }, session: { id: uuidv7() } };
}

// What the hub asks of a socket: it counts in the caps of its user.
function createMember(fastify, userId) {
  return {
    userId,
    sid: uuidv7(),
    context: fastify.context,
    closed: Promise.resolve(true),
    beat: () => true,
    end: () => true,
    destroy: () => true,
  };
}

describe('admitSocket', () => {
  test('refuses a request without a user, a session or a reply with a TypeError, and a context without the hub of the realtime plugin', async (t) => {
    const fastify = await buildOpenApp(t);
    const request = createSignedRequest();
    const bare = createContext({ config: fastify.config, log: fastify.log });

    [{}, { user: request.user }, { session: request.session }, null].forEach((partial) => {
      assert.throws(() => runInApp(fastify, () => admitSocket(partial, {})), { name: 'TypeError', message: /^admitSocket\(request, reply\) requires the request of a signed-in user and its reply/ });
    });
    assert.throws(() => runInApp(fastify, () => admitSocket(request)), TypeError);
    assert.throws(() => runInContext(bare, () => admitSocket(request, {})), { message: 'admitSocket(request, reply) requires the realtime plugin: the context has no hub' });
    assert.equal(request[SOCKET_DECORATOR], undefined);
  });

  test('keeps the reply on the request it lets through, and refuses a session known revoked with 401 and the challenge, a user at maxConnectionsPerUser with 429 and Retry-After, and any while the hub closes with 503', async (t) => {
    const fastify = await buildOpenApp(t, { realtime: { maxConnectionsPerUser: 1 } });
    const admitted = createSignedRequest();
    const revoked = createSignedRequest();
    const reply = {};

    runInApp(fastify, () => admitSocket(admitted, reply));
    fastify.realtime.join(createMember(fastify, admitted.user.id));
    await runInApp(fastify, () => markSessionsRevoked([revoked.session.id]));

    assert.equal(admitted[SOCKET_DECORATOR], reply);
    assert.throws(() => runInApp(fastify, () => admitSocket(createSignedRequest(admitted.user.id), {})), {
      code: ERROR_CODE.RATE_LIMIT_ERROR,
      headers: { [HEADER.RETRY_AFTER]: String(convertStringToWholeSeconds(fastify.config.realtime.reconnectDelay)) },
    });
    assert.throws(() => runInApp(fastify, () => admitSocket(revoked, {})), {
      code: ERROR_CODE.SESSION_REVOKED,
      headers: { [HEADER.WWW_AUTHENTICATE]: 'Bearer' },
    });

    await fastify.realtime.close();

    assert.throws(() => runInApp(fastify, () => admitSocket(createSignedRequest(), {})), { code: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR });
    assert.equal(revoked[SOCKET_DECORATOR], undefined);
  });
});

describe('defineSocket: replies and pushes', () => {
  test('a message with an id gets one reply cut to its 200, one without gets none, a message without a body gets no data whatever it sent, and keys a frame or its data adds are left out', async (t) => {
    const calls = [];

    function addNote(socket, data) {
      calls.push([NOTE_ADD, data]);

      return { id: NOTE_ID, title: data.title, secret: SECRET };
    }

    function ping(socket, data) {
      calls.push([PING, data]);

      return pong();
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: {
          [NOTE_ADD]: { schema: NOTE_SCHEMA, handler: addNote },
          [PING]: { schema: ID_SCHEMA, handler: ping },
        },
      },
    });
    const client = await connect(app);

    client.send({ type: NOTE_ADD, data: { title: 'first' } });
    client.send({
      type: NOTE_ADD,
      id: 'n-1',
      data: { title: 'second', unknown: true },
      sentAt: 'a key of a newer page',
    });
    client.send({ type: PING, id: 'p-1', data: { title: 'unchecked' } });
    await client.nextFrame(hasId('p-1'));

    assert.deepEqual(client.frames, [
      replyOf(NOTE_ADD, 'n-1', { id: NOTE_ID, title: 'second' }),
      replyOf(PING, 'p-1', { id: NOTE_ID }),
    ]);
    assert.deepEqual(calls, [[NOTE_ADD, { title: 'first' }], [NOTE_ADD, { title: 'second' }], [PING, undefined]]);
  });

  test('socket.send() pushes an event at once, cut to its 200 and with no id, and refuses a type the events do not declare with a TypeError', async (t) => {
    const refusals = [];

    function addNote(socket, data) {
      socket.send(NOTE_SAVED, { id: NOTE_ID, title: data.title, secret: SECRET });

      try {
        socket.send(UNKNOWN, {});
      } catch (error) {
        refusals.push(error);
      }

      return { id: NOTE_ID, title: data.title };
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: { [NOTE_ADD]: { schema: NOTE_SCHEMA, handler: addNote } },
        events: { [NOTE_SAVED]: SAVED_SCHEMA },
      },
    });
    const client = await connect(app);

    client.send({ type: NOTE_ADD, id: 'n-1', data: { title: 'hello' } });
    await client.nextFrame(hasId('n-1'));

    assert.deepEqual(client.frames, [
      pushOf(NOTE_SAVED, { id: NOTE_ID, title: 'hello' }),
      replyOf(NOTE_ADD, 'n-1', { id: NOTE_ID, title: 'hello' }),
    ]);
    assert.deepEqual(refusals.map((error) => [error.name, error.message]), [
      ['TypeError', `socket.send(type, data) requires a type of the events of defineSocket(): "${UNKNOWN}" is not one`],
    ]);
  });

  test('a message or an event whose 200 has no data sends data null, whatever its handler returns or a push is given', async (t) => {
    function leak() {
      return { id: NOTE_ID, secret: SECRET };
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: { [NOTE_ADD]: { schema: BARE_SCHEMA, handler: leak } },
        events: { [NOTE_SAVED]: BARE_SCHEMA },
        onOpen: (socket) => socket.send(NOTE_SAVED, leak()),
      },
    });
    const client = await connect(app);

    client.send({ type: NOTE_ADD, id: 'n-1' });
    await client.nextFrame(hasId('n-1'));

    assert.deepEqual(client.frames, [pushOf(NOTE_SAVED, null), replyOf(NOTE_ADD, 'n-1', null)]);
  });

  test('a handler runs in the context of the upgrade, with a frozen socket of the user id alone, the params and the query; the open line tells the user under the id of that request', async (t) => {
    const seen = [];

    function ping(socket) {
      seen.push({ socket, requestId: getContext().requestId });

      return pong();
    }

    const app = await openSocketApp(t, { [ROOM_URL]: { messages: { [PING]: { schema: ID_SCHEMA, handler: ping } } } }, { schemas: { [ROOM_URL]: ROOM_SCHEMA } });
    const device = createDevice();
    const client = await connect(app, { path: `${SOCKET_URL}/lobby?topic=news`, device });

    client.send({ type: PING, id: 'p-1' });
    await client.nextFrame(hasId('p-1'));

    const [{ socket, requestId }] = seen;
    const [opened, ...others] = findLogLines(app.sink, OPENED_MESSAGE);

    assert.deepEqual(Object.keys(socket), ['user', 'params', 'query', 'send']);
    assert.deepEqual(pick(socket, ['user', 'params', 'query']), { user: { id: device.userId }, params: { room: 'lobby' }, query: { topic: 'news' } });
    assert.ok([socket, socket.user, socket.params, socket.query].every((value) => Object.isFrozen(value)));
    assert.deepEqual([opened.level, opened.realtime, opened.requestId, others], [LOG_LEVEL.INFO, { userId: device.userId }, requestId, []]);
    assert.equal(uuidVersion(requestId), REQUEST_ID_VERSION);
    assert.equal(app.fastify.realtime.countConnections(), 1);
  });
});

describe('defineSocket: failures of a message', () => {
  test('data its body refuses gets an error frame equal to the 422 body a route of the same schema answers, the handler is not called, and the socket stays', async (t) => {
    const calls = [];

    function addNote(socket, data) {
      calls.push(data);

      return { id: NOTE_ID, title: data.title };
    }

    function answerNote(request, reply) {
      return reply.ok({ id: NOTE_ID, title: request.body.title });
    }

    const app = await openSocketApp(t, { [SOCKET_URL]: { messages: { [NOTE_ADD]: { schema: NOTE_SCHEMA, handler: addNote } } } }, {
      routes: (fastify) => fastify.post(NOTES_URL, { schema: NOTE_SCHEMA, security: { auth: true } }, answerNote),
    });
    const device = createDevice();
    const client = await connect(app, { device });
    const invalid = { title: '', count: 0 };
    const response = await app.fastify.inject({
      method: HTTP_METHOD.POST,
      url: NOTES_URL,
      headers: issueFor(app.fastify, [], device).headers,
      payload: invalid,
    });

    client.send({ type: NOTE_ADD, id: 'v-1', data: invalid });
    client.send({ type: NOTE_ADD, id: 'n-1', data: { title: 'valid' } });
    await client.nextFrame(hasId('n-1'));

    const [failure, reply] = client.frames;
    const [opened] = findLogLines(app.sink, OPENED_MESSAGE);

    assert.equal(response.statusCode, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    assert.equal(response.json().validation.length, 2);
    assert.deepEqual(pick(failure, ['type', 'id']), { type: SOCKET_FRAME_TYPE.ERROR, id: 'v-1' });
    assert.deepEqual(omit(failure, ['type', 'id', 'meta']), omit(response.json(), ['meta']));
    assert.equal(readFrameRequestId(failure), opened.requestId);
    assert.deepEqual(reply, replyOf(NOTE_ADD, 'n-1', { id: NOTE_ID, title: 'valid' }));
    assert.deepEqual(calls, [{ title: 'valid' }]);
  });

  test('an unknown type gets NOT_FOUND_ERROR, an AppError of a handler its code and data, each with the id if the message had one and logged at warn, and a later message is answered', async (t) => {
    function refuse() {
      throw new AppError(ERROR_CODE.NO_CHANGES, { data: { field: 'title' } });
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: {
          [FAIL]: { schema: ID_SCHEMA, handler: refuse },
          [PING]: pingMessage(),
        },
      },
    });
    const client = await connect(app);

    client.send({ type: UNKNOWN, id: 'u-1', data: {} });
    client.send({ type: UNKNOWN });
    client.send({ type: FAIL, id: 'f-1' });
    client.send({ type: PING, id: 'p-1' });
    await client.nextFrame(hasId('p-1'));

    assert.deepEqual(client.frames.map((frame) => omit(frame, ['meta'])), [
      errorFrameOf('u-1', ERROR_CODE.NOT_FOUND_ERROR, 'Not found'),
      errorFrameOf(undefined, ERROR_CODE.NOT_FOUND_ERROR, 'Not found'),
      errorFrameOf('f-1', ERROR_CODE.NO_CHANGES, 'No changes', { field: 'title' }),
      replyOf(PING, 'p-1', { id: NOTE_ID }),
    ]);
    client.frames.slice(0, -1).forEach((frame) => readFrameRequestId(frame));
    assert.deepEqual(describeFailureLines(app.sink), [
      [LOG_LEVEL.WARN, { type: 'AppError', message: 'Not found' }],
      [LOG_LEVEL.WARN, { type: 'AppError', message: 'Not found' }],
      [LOG_LEVEL.WARN, { type: 'AppError', message: 'No changes' }],
    ]);
  });

  test('a plain Error of a handler gets a SERVER_ERROR frame, an error line and an alert, as a route would, and the socket stays: a later message is answered', async (t) => {
    function crash() {
      throw new Error('The handler broke');
    }

    const app = await openAlertedApp(t, {
      [SOCKET_URL]: {
        messages: {
          [FAIL]: { schema: ID_SCHEMA, handler: crash },
          [PING]: pingMessage(),
        },
      },
    });
    const client = await connect(app);

    client.send({ type: FAIL, id: 'f-1' });
    client.send({ type: PING, id: 'p-1' });
    await client.nextFrame(hasId('p-1'));
    await waitFor(() => app.receiver.requests.length > 0, 'the alert of the failed message');

    const [failure, reply] = client.frames;

    assert.deepEqual(omit(failure, ['meta']), errorFrameOf('f-1', ERROR_CODE.SERVER_ERROR, 'Server error'));
    readFrameRequestId(failure);
    assert.deepEqual(reply, replyOf(PING, 'p-1', { id: NOTE_ID }));
    assert.deepEqual(describeFailureLines(app.sink), [[LOG_LEVEL.ERROR, { type: 'Error', message: 'The handler broke' }]]);
    assert.deepEqual(readTitles(app.receiver), [SERVER_ERROR_TITLE]);
  });
});

describe('defineSocket: order', () => {
  test('replies keep the order of the messages under a slow handler, the next one waiting for it, while a push goes out at once', async (t) => {
    const calls = [];
    const handles = [];
    const latch = Promise.withResolvers();

    async function runSlow() {
      calls.push('slow:start');
      await latch.promise;
      calls.push('slow:end');

      return pong();
    }

    function runFast() {
      calls.push(FAST);

      return pong();
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: {
          [SLOW]: { schema: ID_SCHEMA, handler: runSlow },
          [FAST]: { schema: ID_SCHEMA, handler: runFast },
        },
        events: { [NOTE_SAVED]: SAVED_SCHEMA },
        onOpen: (socket) => handles.push(socket),
      },
    });
    const client = await connect(app);

    client.send({ type: SLOW, id: 's-1' });
    await waitFor(() => calls.includes('slow:start'), 'the slow handler to start');

    const serverSocket = await findServerSocket(app.fastify);
    const arrived = once(serverSocket, 'message');

    client.send({ type: FAST, id: 'f-1' });
    await arrived;

    assert.deepEqual(calls, ['slow:start']);
    assert.equal(handles[0].send(NOTE_SAVED, { id: NOTE_ID, title: 'meanwhile' }), true);
    await client.nextFrame((frame) => frame.type === NOTE_SAVED);
    latch.resolve(true);
    await client.nextFrame(hasId('f-1'));

    assert.deepEqual(client.frames, [
      pushOf(NOTE_SAVED, { id: NOTE_ID, title: 'meanwhile' }),
      replyOf(SLOW, 's-1', { id: NOTE_ID }),
      replyOf(FAST, 'f-1', { id: NOTE_ID }),
    ]);
    assert.deepEqual(calls, ['slow:start', 'slow:end', FAST]);
  });

  test('onOpen runs before the first message and may send: a message that arrives meanwhile waits for it', async (t) => {
    const calls = [];
    const latch = Promise.withResolvers();

    async function welcome(socket) {
      calls.push('open:start');
      socket.send(NOTE_SAVED, { id: NOTE_ID, title: 'welcome' });
      await latch.promise;
      calls.push('open:end');
    }

    function ping() {
      calls.push(PING);

      return pong();
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: { [PING]: { schema: ID_SCHEMA, handler: ping } },
        events: { [NOTE_SAVED]: SAVED_SCHEMA },
        onOpen: welcome,
      },
    });
    const client = await connect(app);

    await waitFor(() => calls.includes('open:start'), 'onOpen to start');

    const serverSocket = await findServerSocket(app.fastify);
    const arrived = once(serverSocket, 'message');

    client.send({ type: PING, id: 'p-1' });
    await arrived;

    assert.deepEqual(calls, ['open:start']);

    latch.resolve(true);
    await client.nextFrame(hasId('p-1'));

    assert.deepEqual(calls, ['open:start', 'open:end', PING]);
    assert.deepEqual(client.frames, [
      pushOf(NOTE_SAVED, { id: NOTE_ID, title: 'welcome' }),
      replyOf(PING, 'p-1', { id: NOTE_ID }),
    ]);
  });

  test('onClose runs once after the close of the page and after every message the page sent before it, the one under way and the one that waited, and cannot send; the close line tells the code and reason of the peer', async (t) => {
    const calls = [];
    const latch = Promise.withResolvers();

    async function runSlow() {
      calls.push('slow:start');
      await latch.promise;
      calls.push('slow:end');

      return pong();
    }

    function runFast() {
      calls.push(FAST);

      return pong();
    }

    function leave(socket) {
      calls.push(['close', socket.send(NOTE_SAVED, { id: NOTE_ID, title: 'too late' })]);
    }

    const app = await openSocketApp(t, {
      [SOCKET_URL]: {
        messages: {
          [SLOW]: { schema: ID_SCHEMA, handler: runSlow },
          [FAST]: { schema: ID_SCHEMA, handler: runFast },
        },
        events: { [NOTE_SAVED]: SAVED_SCHEMA },
        onClose: leave,
      },
    });
    const client = await connect(app);

    client.send({ type: SLOW });
    await waitFor(() => calls.includes('slow:start'), 'the slow handler to start');

    const serverSocket = await findServerSocket(app.fastify);
    const arrived = once(serverSocket, 'message');

    client.send({ type: FAST });
    await arrived;

    const closedOnServer = once(serverSocket, 'close');

    await client.close(PEER_CLOSE.code, PEER_CLOSE.reason);
    await closedOnServer;

    assert.deepEqual(calls, ['slow:start']);
    assert.equal(app.fastify.realtime.countConnections(), 0);

    latch.resolve(true);
    await waitFor(() => calls.length === 4, 'onClose to run');

    const [closed, ...others] = findLogLines(app.sink, CLOSED_MESSAGE);

    assert.deepEqual(calls, ['slow:start', 'slow:end', FAST, ['close', false]]);
    assert.deepEqual(omit(closed.realtime, ['durationMs']), {
      ...PEER_CLOSE,
      isClosedByServer: false,
      messageCount: 2,
    });
    assert.ok(Number.isInteger(closed.realtime.durationMs) && closed.realtime.durationMs >= 0);
    assert.deepEqual([closed.level, others], [LOG_LEVEL.INFO, []]);
  });

  // ws reads a message and the close frame behind it on one stack: the socket is closing before the job of the message
  // has started.
  test('a message the page sends right before its close runs its handler, and onClose after it: from the WebSocket of Node, and from one raw write of the message and the close frame, whose reply is dropped', async (t) => {
    const calls = [];

    function ping(socket) {
      calls.push([PING, socket.user.id]);

      return pong();
    }

    function leave(socket) {
      calls.push([ON_CLOSE, socket.user.id]);
    }

    const app = await openSocketApp(t, { [SOCKET_URL]: { messages: { [PING]: { schema: ID_SCHEMA, handler: ping } }, onClose: leave } });
    const [node, raw] = [createDevice(), createDevice()];
    const client = await connect(app, { device: node });
    const peer = await connectRaw(app, raw);

    client.send({ type: PING, id: 'p-1' });
    client.close(PEER_CLOSE.code, PEER_CLOSE.reason);
    await peer.write(Buffer.concat([
      encodeClientFrame(JSON.stringify({ type: PING, id: 'p-2' })),
      encodeClientFrame(PEER_CLOSE, { opcode: OPCODE.CLOSE }),
    ]));
    await waitFor(() => calls.length === 4, 'both messages and both onClose');
    await peer.closed;

    assert.deepEqual([node, raw].map(({ userId }) => listCallsOf(calls, userId)), [[PING, ON_CLOSE], [PING, ON_CLOSE]]);
    assert.deepEqual(peer.frames.map((frame) => frame.opcode), [OPCODE.CLOSE]);
  });
});

describe('defineSocket: failures of onOpen', () => {
  test('an AppError of onOpen closes the socket with 1008 and its code, at warn; a plain Error with 1011 SERVER_ERROR, at error and with an alert', async (t) => {
    function refuseOpen() {
      throw new AppError(ERROR_CODE.AUTHORIZATION_ERROR);
    }

    function breakOpen() {
      throw new Error('onOpen broke');
    }

    const app = await openAlertedApp(t, {
      [SOCKET_URL]: { messages: { [PING]: pingMessage() }, onOpen: refuseOpen },
      [BROKEN_URL]: { messages: { [PING]: pingMessage() }, onOpen: breakOpen },
    });
    const refused = connectAt(app, SOCKET_URL);
    const broken = connectAt(app, BROKEN_URL);
    const closes = await Promise.all([refused.closed, broken.closed]);

    await waitFor(() => app.receiver.requests.length > 0, 'the alert of the broken onOpen');

    assert.deepEqual(closes, [
      { code: SOCKET_CLOSE_CODE.POLICY_VIOLATION, reason: ERROR_CODE.AUTHORIZATION_ERROR, wasClean: true },
      { code: SOCKET_CLOSE_CODE.INTERNAL_ERROR, reason: ERROR_CODE.SERVER_ERROR, wasClean: true },
    ]);
    assert.deepEqual(describeFailureLines(app.sink).toSorted((left, right) => left[0] - right[0]), [
      [LOG_LEVEL.WARN, { type: 'AppError', message: 'Authorization error' }],
      [LOG_LEVEL.ERROR, { type: 'Error', message: 'onOpen broke' }],
    ]);
    assert.deepEqual(readTitles(app.receiver), [SERVER_ERROR_TITLE]);
  });
});
