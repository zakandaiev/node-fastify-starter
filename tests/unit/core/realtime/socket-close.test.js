import { createRealtimeConfig } from '#config/realtime.js';
import { defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_CLOSE_CODE, SOCKET_FRAME_TYPE } from '#enums/socket.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { buildOpenApp, issueFor } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { ALIVE_MARK, REVOKED_MARK } from '#root/tests/helper/session.js';
import {
  encodeClientFrame,
  OPCODE,
  openSocket,
  upgradeRaw,
} from '#root/tests/helper/websocket.js';
import { convertStringToMs } from '#utils/date.js';
import { UUID_LENGTH, uuidv7 } from '#utils/id.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';
const SWITCHING_PROTOCOLS = 101;
const ABNORMAL_CLOSE_CODE = 1006;

const SOCKET_URL = '/api/v1/socket-close-test';

const CLOSED_MESSAGE = 'A socket closed';
const SOCKET_ERROR_MESSAGE = 'A socket closed on an error';
const OPEN_FAILED_MESSAGE = 'A socket failed to open';
const SOCKET_FAILED_MESSAGE = 'A socket failed';
const SLOW_CLIENT_MESSAGE = 'A socket was cut: its client does not read what it is sent';
const PUSH_CHECK_FAILED_MESSAGE = 'A socket could not check its session after a push: the next beat tries again';
const REQUEST_FAILED_MESSAGE = 'Request failed';

const TOO_LARGE_CODE = 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH';
const TOO_MANY_PARTS_CODE = 'WS_ERR_TOO_MANY_BUFFERED_PARTS';

const MESSAGE_EVENT = 'message';
const PONG_EVENT = 'pong';

const PROTO_KEY = '__proto__';

// The key with its first character escaped, as a page may send it: JSON.parse decodes it to the same key.
const ESCAPED_PROTO_KEY = `\\u${PROTO_KEY.charCodeAt(0).toString(16).padStart(4, '0')}${PROTO_KEY.slice(1)}`;

const PING = 'ping';
const SLOW = 'slow';
const NOTE_SAVED = 'note.saved';
const BLOB = 'blob';
const ON_CLOSE = 'onClose';

const SLOW_START = 'slow:start';
const SLOW_END = 'slow:end';
const APP_ON_CLOSE = 'app:onClose';
const APP_CLOSED = 'app:closed';
const HUB_WAITING = 'the close of the hub waits';

const PEER_CLOSE = Object.freeze({ code: 4000, reason: 'page left' });

const NOTE_ID = 7;
const FILLER = 'x';

// More than one read of the socket takes: a cut in place of the close of ws would reach the peer as 1006.
const LARGE_MESSAGE_BYTES = 64 * 1024;

// A push of this size, and a bound on the pushes that cannot fill the buffers of any kernel before the cut.
const BLOB_BYTES = 64 * 1024;
const MAX_PUSHES = 1024;

// A session the registry has found alive is asked again at the next check: a mark the test changes is read there.
const SHORT_MEMORY = Object.freeze({ registryMemoryTtl: '0.001s' });
const SHORT_MEMORY_MS = convertStringToMs(SHORT_MEMORY.registryMemoryTtl);

const BEAT = '0.1s';

// The pong of the beat that checked a session may come after the read of its mark: three pongs make two beats after it.
const PONGS_AFTER_READ = 3;

const SHORT_CLOSE_TIMEOUT = '0.3s';
const SHORT_CLOSE_MS = convertStringToMs(SHORT_CLOSE_TIMEOUT);

// A timer may fire a little before its time by the clock of performance.now(); a close it ends comes this late at most.
const EARLY_MS = 20;
const LATE_MS = 1500;

// Long enough that a raw peer of a test outlives what the test waits for.
const PEER_TIMEOUT_MS = 10000;

const MAX_MESSAGES = 3;

// A window no test outlives: the count of messages closes the socket, never the clock.
const WIDE_WINDOW_SOCKET = Object.freeze({ ...createRealtimeConfig().socket, maxMessages: MAX_MESSAGES, messageWindow: '1m' });

// A window the test waits out between messages: only those still waiting or running can close the socket.
const NARROW_WINDOW_SOCKET = Object.freeze({ ...createRealtimeConfig().socket, maxMessages: MAX_MESSAGES, messageWindow: '0.05s' });
const NARROW_WINDOW_MS = convertStringToMs(NARROW_WINDOW_SOCKET.messageWindow);

const NOTE_SOURCE = Object.freeze({
  properties: {
    id: { type: 'integer' },
    title: { type: 'string', minLength: 1, maxLength: 20 },
    text: { type: 'string' },
  },
});

const ID_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['id'] }).build();
const SAVED_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['id', 'title'] }).build();
const BLOB_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['text'] }).build();

function pong() {
  return { id: NOTE_ID };
}

function recordedPing(calls) {
  function ping() {
    calls.push(PING);

    return pong();
  }

  return { schema: ID_SCHEMA, handler: ping };
}

// Before the app is built, so before its close: node:test runs t.after hooks in the order they came, and the close of
// the app waits for every socket still open.
function trackPeers(t) {
  const cleanups = new Set();

  t.after(() => Promise.all([...cleanups].map((cleanup) => cleanup())));

  return cleanups;
}

// Redis says every session is alive unless "marks" says otherwise, and the database is down. "onAppClose" joins the
// onClose hooks of the app.
async function openSocketApp(t, definition, { onAppClose, ...sections } = {}) {
  const cleanups = trackPeers(t);
  const sink = createLogSink();
  const fastify = await buildOpenApp(t, { ...sections, logger: { level: 'info', stream: sink.stream } });
  const security = { auth: true, rateLimit: fastify.config.rateLimit.routes.stream };

  fastify.get(SOCKET_URL, { websocket: true, security }, defineSocket(definition));

  if (onAppClose) {
    fastify.addHook('onClose', onAppClose);
  }

  await fastify.listen({ host: LOOPBACK, port: 0 });

  return {
    fastify,
    sink,
    cleanups,
    port: fastify.server.address().port,
  };
}

function createDevice() {
  return { userId: uuidv7(), sid: uuidv7() };
}

async function connect(app, device = createDevice()) {
  const client = openSocket(`ws://${LOOPBACK}:${app.port}${SOCKET_URL}`, { headers: issueFor(app.fastify, [], device).headers });

  app.cleanups.add(() => client.terminate());
  await client.opened;

  return client;
}

// The check of the upgrade came before the open: once its memory has run out, the next check asks Redis. A message
// sent at once may come within that millisecond on a warm process.
async function connectForgotten(app, device) {
  const client = await connect(app, device);
  const openedAt = performance.now();

  await waitFor(() => performance.now() > openedAt + SHORT_MEMORY_MS, 'the registry to forget the check of the upgrade');

  return client;
}

// A peer that answers nothing by itself: no pong, no close.
async function connectRaw(app, device = createDevice()) {
  const peer = await upgradeRaw(app.port, {
    path: SOCKET_URL,
    headers: issueFor(app.fastify, [], device).headers,
    timeoutMs: PEER_TIMEOUT_MS,
  });

  assert.equal(peer.statusCode, SWITCHING_PROTOCOLS);
  app.cleanups.add(() => peer.destroy());

  return peer;
}

// The socket on the side of the server: a listener a test puts on it runs after those of the kit.
function findServerSocket(fastify) {
  return waitFor(() => [...fastify.websocketServer.clients].at(-1), 'the socket on the side of the server');
}

// The line of a close comes once the server has its close event, a moment after the peer has its own.
async function waitForClosedLine(sink) {
  const [line] = await waitFor(() => {
    const lines = findLogLines(sink, CLOSED_MESSAGE);

    return lines.length > 0 && lines;
  }, 'the close line');

  return line;
}

function describeClosedLine(line) {
  return omit(line.realtime, ['durationMs']);
}

function closedLineOf(code, reason, messageCount) {
  return {
    code,
    reason,
    isClosedByServer: true,
    messageCount,
  };
}

function closeOf(code, reason) {
  return { code, reason, wasClean: true };
}

function hasId(id) {
  return (frame) => frame.id === id;
}

function isOpcode(opcode) {
  return (frame) => frame.opcode === opcode;
}

function toTextFrames(values) {
  return Buffer.concat(values.map((value) => encodeClientFrame(JSON.stringify(value))));
}

function replyOf(id) {
  return {
    type: PING,
    id,
    status: 'success',
    data: { id: NOTE_ID },
  };
}

// A mark of the fake Redis that counts the checks of the session that read it, and that a test changes on the way.
function createCountedMark(sid) {
  const mark = { value: ALIVE_MARK, readCount: 0, marks: {} };

  Object.defineProperty(mark.marks, sid, {
    enumerable: true,
    get() {
      mark.readCount += 1;

      return mark.value;
    },
  });

  return mark;
}

function countEvents(serverSocket, event) {
  const counter = { count: 0 };

  serverSocket.on(event, () => {
    counter.count += 1;
  });

  return counter;
}

function pushNote(handle) {
  return handle.send(NOTE_SAVED, { id: NOTE_ID, title: 'pushed' });
}

// The reads of the mark from a push on, counted once two beats have followed the first one.
async function countPushReads(mark, pongs, handle) {
  const { readCount } = mark;

  pushNote(handle);
  await waitFor(() => mark.readCount > readCount, 'the beat after the push to ask for the session');

  const pongCount = pongs.count;

  await waitFor(() => pongs.count >= pongCount + PONGS_AFTER_READ, 'two beats after the read');

  return mark.readCount - readCount;
}

// One text message cut into frames: the first carries its type, the others continue it, and the last one ends it.
function toFragments(count) {
  return Buffer.concat(Array.from({ length: count }, (_, index) => encodeClientFrame(FILLER, {
    opcode: index === 0 ? OPCODE.TEXT : OPCODE.CONTINUATION,
    isFinal: index === count - 1,
  })));
}

// Waits out the window the message that came last opened: by the clock of the test, which reads it after the kit did.
function waitOutWindow(arrivedAt) {
  return waitFor(() => performance.now() > arrivedAt + NARROW_WINDOW_MS, 'the window of the last message to end');
}

async function sendArrived(serverSocket, client, value) {
  const arrived = once(serverSocket, MESSAGE_EVENT);

  client.send(value);
  await arrived;

  return performance.now();
}

// Synchronous: the bytes pile up in one turn of the loop, as a burst of pushes does. Each push meets the backlog read
// just before it, as the kit reads it.
function pushUntilRefused(handle, serverSocket, data, pushesLeft = MAX_PUSHES) {
  const bufferedBytes = serverSocket.bufferedAmount;

  if (pushesLeft === 0 || !handle.send(BLOB, data)) {
    return { pushCount: MAX_PUSHES - pushesLeft, bufferedBytes };
  }

  return pushUntilRefused(handle, serverSocket, data, pushesLeft - 1);
}

async function recordWhenSettled(events, name, promise) {
  await promise;
  events.push(name);

  return true;
}

// The message of the socket waits for the test, which follows the close of the app through "events": the handler,
// onClose with whether the server still listens, the onClose hooks of the app and the end of its close.
async function openHeldApp(t, events) {
  const latch = Promise.withResolvers();

  async function runHeld() {
    events.push(SLOW_START);
    await latch.promise;
    events.push(SLOW_END);

    return pong();
  }

  const app = await openSocketApp(t, {
    messages: { [SLOW]: { schema: ID_SCHEMA, handler: runHeld } },
    onClose: () => events.push([ON_CLOSE, app.fastify.server.listening]),
  }, {
    onAppClose: async () => {
      events.push(APP_ON_CLOSE);
    },
  });

  app.cleanups.add(() => latch.resolve(true));

  return { app, latch };
}

// The message is let go once the close of the hub has lasted a turn of the loop: one that did not wait for the socket
// ends within that turn, and the race tells which.
async function closeWhileHeld(app, latch, events) {
  const closing = recordWhenSettled(events, APP_CLOSED, app.fastify.close());

  await waitFor(() => app.fastify.realtime.isClosing(), 'the close to reach the hub');

  const hubClose = await Promise.race([app.fastify.realtime.close(), nextTurn(HUB_WAITING)]);

  latch.resolve(true);
  await closing;

  return hubClose;
}

describe('defineSocket: what closes a socket', () => {
  test('a binary frame closes it with 1003 UNSUPPORTED_MEDIA_TYPE_ERROR: the close line tells the code and the reason the server sent, though the echo of the peer carries no reason', async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } });
    const client = await connect(app);

    client.sendRaw(Uint8Array.of(1, 2, 3));

    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNSUPPORTED_DATA, ERROR_CODE.UNSUPPORTED_MEDIA_TYPE_ERROR));
    assert.deepEqual(describeClosedLine(await waitForClosedLine(app.sink)), closedLineOf(SOCKET_CLOSE_CODE.UNSUPPORTED_DATA, ERROR_CODE.UNSUPPORTED_MEDIA_TYPE_ERROR, 1));
    assert.deepEqual(calls, []);
  });

  test('a text that is no frame closes it with 1008 BAD_REQUEST_ERROR: no JSON, JSON that is no object, no type or one that is no text, an id that is no text, is empty, holds a space or passes the length of a UUID; the handler never runs', async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } });
    const longestId = FILLER.repeat(UUID_LENGTH);
    const texts = ['{', '[]', JSON.stringify(PING), 'null', '{}', JSON.stringify({ type: NOTE_ID }), ...[NOTE_ID, '', 'p 1', `${longestId}${FILLER}`].map((id) => JSON.stringify({ type: PING, id }))];
    const clients = await Promise.all(texts.map(() => connect(app)));
    const control = await connect(app);

    clients.forEach((client, index) => client.sendRaw(texts[index]));
    control.send({ type: PING, id: longestId });

    const closes = await Promise.all(clients.map((client) => client.closed));

    assert.deepEqual(await control.nextFrame(hasId(longestId)), replyOf(longestId));
    assert.deepEqual(closes, texts.map(() => closeOf(SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.BAD_REQUEST_ERROR)));
    assert.deepEqual(calls, [PING]);
  });

  // The JSON body parser of a route refuses them: a handler may copy the data of a message as it would copy a body.
  test('a frame with a key that names a prototype closes it with 1008 BAD_REQUEST_ERROR, at any depth and in either spelling: "__proto__", and "constructor" with "prototype"; a "constructor" without one is answered', async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } });
    const texts = [
      `{"type":"${PING}","${PROTO_KEY}":{"isAdmin":true}}`,
      `{"type":"${PING}","data":{"note":{"${ESCAPED_PROTO_KEY}":{"isAdmin":true}}}}`,
      `{"type":"${PING}","data":{"constructor":{"prototype":{"isAdmin":true}}}}`,
    ];
    const clients = await Promise.all(texts.map(() => connect(app)));
    const control = await connect(app);

    clients.forEach((client, index) => client.sendRaw(texts[index]));
    control.sendRaw(`{"type":"${PING}","id":"c-1","data":{"constructor":{"name":"note"}}}`);
    await waitFor(() => findLogLines(app.sink, CLOSED_MESSAGE).length === texts.length, 'every refused socket to close');

    const closes = await Promise.all(clients.map((client) => client.closed));

    assert.deepEqual(await control.nextFrame(hasId('c-1')), replyOf('c-1'));
    assert.deepEqual(closes, texts.map(() => closeOf(SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.BAD_REQUEST_ERROR)));
    assert.deepEqual(calls, [PING]);
  });

  test('more than maxMessages in messageWindow close it with 1008 RATE_LIMIT_ERROR, in one write or one at a time; the close line tells the code the server sent, though the peer never answered it', async (t) => {
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing([]) } }, { realtime: { socket: WIDE_WINDOW_SOCKET } });
    const flood = Array.from({ length: MAX_MESSAGES + 1 }, (_, index) => ({ type: PING, id: `f-${index}` }));
    const peer = await connectRaw(app);

    await peer.write(toTextFrames(flood));

    const close = await peer.nextFrame(isOpcode(OPCODE.CLOSE));

    peer.destroy();

    const closedLine = await waitForClosedLine(app.sink);
    const client = await connect(app);
    const replies = await flood.slice(0, MAX_MESSAGES).reduce(async (previous, value) => {
      const frames = await previous;

      client.send(value);

      return [...frames, await client.nextFrame(hasId(value.id))];
    }, Promise.resolve([]));

    client.send(flood.at(-1));

    assert.deepEqual(close.payload, { code: SOCKET_CLOSE_CODE.POLICY_VIOLATION, reason: ERROR_CODE.RATE_LIMIT_ERROR });
    assert.deepEqual(describeClosedLine(closedLine), closedLineOf(SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.RATE_LIMIT_ERROR, MAX_MESSAGES + 1));
    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.RATE_LIMIT_ERROR));
    assert.deepEqual(replies, flood.slice(0, MAX_MESSAGES).map(({ id }) => replyOf(id)));
    assert.equal(client.frames.length, MAX_MESSAGES);
  });

  test('maxMessages waiting or running close it with 1008 RATE_LIMIT_ERROR, though each came in a window of its own: the handler they wait for runs once, and nothing is answered after the close', async (t) => {
    const calls = [];
    const latch = Promise.withResolvers();

    async function runSlow() {
      calls.push(SLOW);
      await latch.promise;

      return pong();
    }

    const app = await openSocketApp(t, { messages: { [SLOW]: { schema: ID_SCHEMA, handler: runSlow } } }, { realtime: { socket: NARROW_WINDOW_SOCKET } });
    const client = await connect(app);
    const serverSocket = await findServerSocket(app.fastify);
    const messages = Array.from({ length: MAX_MESSAGES + 1 }, (_, index) => ({ type: SLOW, id: `s-${index}` }));
    const lastArrivedAt = await messages.slice(0, MAX_MESSAGES).reduce(async (previous, value) => {
      await waitOutWindow(await previous);

      return sendArrived(serverSocket, client, value);
    }, Promise.resolve(0));

    await waitOutWindow(lastArrivedAt);
    client.send(messages.at(-1));

    const closed = await client.closed;

    latch.resolve(true);
    await waitForClosedLine(app.sink);

    assert.deepEqual(closed, closeOf(SOCKET_CLOSE_CODE.POLICY_VIOLATION, ERROR_CODE.RATE_LIMIT_ERROR));
    assert.deepEqual([calls, client.frames], [[SLOW], []]);
  });

  test('maxMessages that come while onOpen runs close nothing, since onOpen does not count among them: each is answered once onOpen ends, and once they are answered one more is, in a window of its own', async (t) => {
    const calls = [];
    const latch = Promise.withResolvers();
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing(calls) },
      onOpen: () => latch.promise,
    }, { realtime: { socket: NARROW_WINDOW_SOCKET } });

    app.cleanups.add(() => latch.resolve(true));

    const client = await connect(app);
    const arrivals = countEvents(await findServerSocket(app.fastify), MESSAGE_EVENT);
    const messages = Array.from({ length: MAX_MESSAGES + 1 }, (_, index) => ({ type: PING, id: `p-${index}` }));
    const early = messages.slice(0, MAX_MESSAGES);

    early.forEach((value) => client.send(value));
    await waitFor(() => arrivals.count === MAX_MESSAGES, 'every message to reach the server');

    const arrivedAt = performance.now();

    assert.deepEqual(calls, []);

    latch.resolve(true);

    const replies = await Promise.all(early.map(({ id }) => client.nextFrame(hasId(id))));

    await waitOutWindow(arrivedAt);
    client.send(messages.at(-1));
    replies.push(await client.nextFrame(hasId(messages.at(-1).id)));

    assert.deepEqual(replies, messages.map(({ id }) => replyOf(id)));
    assert.deepEqual([calls.length, app.fastify.realtime.countConnections(), findLogLines(app.sink, CLOSED_MESSAGE)], [MAX_MESSAGES + 1, 1, []]);
  });

  // ws closes by itself and only then emits the error: a cut there would reach the peer as 1006.
  test('a message over maxMessageBytes, 64 KiB here, is closed by ws with 1009 and no reason: a warn line with the code of ws, no error line, and the close line tells a close of the server', async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } });
    const client = await connect(app);

    client.sendRaw(FILLER.repeat(LARGE_MESSAGE_BYTES));

    const closed = await client.closed;
    const closedLine = await waitForClosedLine(app.sink);

    assert.deepEqual(closed, closeOf(SOCKET_CLOSE_CODE.MESSAGE_TOO_BIG, ''));
    assert.deepEqual(findLogLines(app.sink, SOCKET_ERROR_MESSAGE).map((line) => [line.level, line.err.code]), [[LOG_LEVEL.WARN, TOO_LARGE_CODE]]);
    assert.deepEqual([...findLogLines(app.sink, OPEN_FAILED_MESSAGE), ...findLogLines(app.sink, SOCKET_FAILED_MESSAGE)], []);
    assert.deepEqual(pick(closedLine.realtime, ['isClosedByServer', 'messageCount']), { isClosedByServer: true, messageCount: 0 });
    assert.deepEqual(calls, []);
  });

  // ws keeps each fragment as an object of its own: past maxFragments it closes the socket itself, and then emits.
  test('a message in more fragments than maxFragments is closed by ws with 1008 and no reason: a warn line with the code of ws, no error line and no close of 1011', async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } });
    const peer = await connectRaw(app);

    await peer.write(toFragments(app.fastify.config.realtime.socket.maxFragments + 1));
    await peer.closed;

    const closedLine = await waitForClosedLine(app.sink);

    assert.deepEqual(peer.frames.map((frame) => [frame.opcode, frame.payload]), [[OPCODE.CLOSE, { code: SOCKET_CLOSE_CODE.POLICY_VIOLATION, reason: '' }]]);
    assert.deepEqual(findLogLines(app.sink, SOCKET_ERROR_MESSAGE).map((line) => [line.level, line.err.code]), [[LOG_LEVEL.WARN, TOO_MANY_PARTS_CODE]]);
    assert.deepEqual([...findLogLines(app.sink, OPEN_FAILED_MESSAGE), ...findLogLines(app.sink, SOCKET_FAILED_MESSAGE)], []);
    assert.deepEqual(pick(closedLine.realtime, ['isClosedByServer', 'messageCount']), { isClosedByServer: true, messageCount: 0 });
    assert.deepEqual(calls, []);
  });
});

describe('defineSocket: the session of a socket', () => {
  test('a mark "0" Redis gets after the open closes the socket with 4401 SESSION_REVOKED at the next message, and the handler does not run', async (t) => {
    const calls = [];
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } }, { marks: mark.marks, auth: SHORT_MEMORY });
    const client = await connectForgotten(app, device);

    mark.value = REVOKED_MARK;
    client.send({ type: PING, id: 'p-1' });

    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));
    assert.deepEqual(describeClosedLine(await waitForClosedLine(app.sink)), closedLineOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED, 1));
    assert.deepEqual([calls, client.frames, app.fastify.realtime.countConnections()], [[], [], 0]);
  });

  // A stream checks its session before each event; a socket that only listens is asked at the beat after it was sent one.
  test('the beat after a push asks for the session, and no beat before it: a socket that was sent nothing stays open past beats with its session marked revoked, and one push closes it with 4401 at the next beat', async (t) => {
    const handles = [];
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing([]) },
      events: { [NOTE_SAVED]: SAVED_SCHEMA },
      onOpen: (socket) => handles.push(socket),
    }, { marks: mark.marks, auth: SHORT_MEMORY, realtime: { heartbeatInterval: BEAT } });
    const client = await connect(app, device);
    const pongs = countEvents(await findServerSocket(app.fastify), PONG_EVENT);
    const { readCount } = mark;

    await waitFor(() => handles.length > 0, 'onOpen to run');
    mark.value = REVOKED_MARK;

    const beatCount = pongs.count;

    await waitFor(() => pongs.count >= beatCount + 2, 'two beats');

    assert.deepEqual([mark.readCount, app.fastify.realtime.countConnections()], [readCount, 1]);
    assert.equal(handles[0].send(NOTE_SAVED, { id: NOTE_ID, title: 'pushed' }), true);
    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));
    assert.ok(mark.readCount > readCount, 'the beat did not ask for the session');
    assert.deepEqual(client.frames, [{ type: NOTE_SAVED, status: 'success', data: { id: NOTE_ID, title: 'pushed' } }]);
  });

  test('the beat after a push asks for the session once, and the beats after it ask no more until the next push; a check answered 503 leaves the push to the next beat, which asks again, and the socket stays', async (t) => {
    const handles = [];
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing([]) },
      events: { [NOTE_SAVED]: SAVED_SCHEMA },
      onOpen: (socket) => handles.push(socket),
    }, { marks: mark.marks, auth: SHORT_MEMORY, realtime: { heartbeatInterval: BEAT } });

    await connect(app, device);

    const pongs = countEvents(await findServerSocket(app.fastify), PONG_EVENT);

    await waitFor(() => handles.length > 0, 'onOpen to run');

    const [handle] = handles;
    const firstReadCount = await countPushReads(mark, pongs, handle);
    const secondReadCount = await countPushReads(mark, pongs, handle);
    const { readCount } = mark;

    mark.value = null;
    pushNote(handle);
    await waitFor(() => mark.readCount >= readCount + 2, 'the beat after the check that failed to ask again');

    assert.deepEqual([firstReadCount, secondReadCount], [1, 1]);
    assert.deepEqual([findLogLines(app.sink, PUSH_CHECK_FAILED_MESSAGE), app.fastify.realtime.countConnections()], [[], 1]);
  });

  // The peer keeps its side open after the FIN of the server: the socket stays closing, and in the hub, until ws cuts it
  // at closeTimeout. The end of the hub sends nothing then, and only its mark drops the message that waits.
  test('a revocation that reaches a socket whose peer has begun its close drops the message that waits: the one under way ends, and onClose runs', async (t) => {
    const calls = [];
    const latch = Promise.withResolvers();

    async function runSlow() {
      calls.push(SLOW_START);
      await latch.promise;
      calls.push(SLOW_END);

      return pong();
    }

    const app = await openSocketApp(t, {
      messages: { [SLOW]: { schema: ID_SCHEMA, handler: runSlow }, [PING]: recordedPing(calls) },
      onClose: () => calls.push(ON_CLOSE),
    }, { realtime: { closeTimeout: SHORT_CLOSE_TIMEOUT } });
    const device = createDevice();
    const peer = await connectRaw(app, device);

    app.cleanups.add(() => latch.resolve(true));
    peer.socket.allowHalfOpen = true;
    await peer.write(Buffer.concat([toTextFrames([{ type: SLOW }, { type: PING }]), encodeClientFrame(PEER_CLOSE, { opcode: OPCODE.CLOSE })]));
    await peer.nextFrame(isOpcode(OPCODE.CLOSE));
    await waitFor(() => calls.includes(SLOW_START), 'the slow handler to start');
    app.fastify.realtime.endSession(device.sid, ERROR_CODE.SESSION_REVOKED);
    latch.resolve(true);
    await waitFor(() => calls.includes(ON_CLOSE), 'onClose to run');

    assert.deepEqual(calls, [SLOW_START, SLOW_END, ON_CLOSE]);
    assert.deepEqual(peer.frames.map((frame) => [frame.opcode, frame.payload]), [[OPCODE.CLOSE, PEER_CLOSE]]);
  });

  test('a message whose session neither Redis nor the database can tell gets a SERVICE_UNAVAILABLE_ERROR frame at warn, and the socket stays: the next message, once Redis answers, gets its reply', async (t) => {
    const calls = [];
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing(calls) } }, { marks: mark.marks, auth: SHORT_MEMORY });
    const client = await connectForgotten(app, device);

    mark.value = null;
    client.send({ type: PING, id: 'p-1' });

    const failure = await client.nextFrame(hasId('p-1'));

    mark.value = ALIVE_MARK;
    client.send({ type: PING, id: 'p-2' });

    assert.deepEqual(await client.nextFrame(hasId('p-2')), replyOf('p-2'));
    assert.deepEqual(omit(failure, ['meta']), {
      type: SOCKET_FRAME_TYPE.ERROR,
      id: 'p-1',
      status: 'error',
      code: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR,
      message: 'Service unavailable',
    });
    assert.deepEqual(findLogLines(app.sink, REQUEST_FAILED_MESSAGE).map((line) => [line.level, line.err.type]), [[LOG_LEVEL.WARN, 'AppError']]);
    assert.deepEqual([calls, app.fastify.realtime.countConnections()], [[PING], 1]);
  });
});

describe('defineSocket: a peer that is gone or does not read', () => {
  test('a peer that answers no ping is cut at the beat after the one that pinged it: it gets one ping and no close frame, and the close line tells 1006 and a close of the server', async (t) => {
    const app = await openSocketApp(t, { messages: { [PING]: recordedPing([]) } }, { realtime: { heartbeatInterval: BEAT } });
    const peer = await connectRaw(app);

    await peer.closed;

    assert.deepEqual(peer.frames.map((frame) => frame.opcode), [OPCODE.PING]);
    assert.deepEqual(describeClosedLine(await waitForClosedLine(app.sink)), closedLineOf(ABNORMAL_CLOSE_CODE, '', 0));
    assert.equal(app.fastify.realtime.countConnections(), 0);
  });

  test('a peer that stops reading is cut by the first push that finds more than maxBufferedBytes waiting, which goes out no more, with a warn line of that backlog: from then on send() returns false, and the socket has left the hub', async (t) => {
    const handles = [];
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing([]) },
      events: { [BLOB]: BLOB_SCHEMA },
      onOpen: (socket) => handles.push(socket),
    });
    const peer = await connectRaw(app);
    const serverSocket = await findServerSocket(app.fastify);
    const data = { text: FILLER.repeat(BLOB_BYTES) };

    await waitFor(() => handles.length > 0, 'onOpen to run');
    peer.socket.pause();

    const { pushCount, bufferedBytes } = pushUntilRefused(handles[0], serverSocket, data);
    const [cut, ...others] = findLogLines(app.sink, SLOW_CLIENT_MESSAGE);

    assert.ok(pushCount < MAX_PUSHES, 'the socket was never cut');
    assert.deepEqual([cut.level, cut.realtime, others], [LOG_LEVEL.WARN, { bufferedBytes }, []]);
    assert.ok(bufferedBytes > app.fastify.config.realtime.maxBufferedBytes, `the cut came at a backlog of ${bufferedBytes} bytes`);
    assert.equal(handles[0].send(BLOB, data), false);
    assert.deepEqual(describeClosedLine(await waitForClosedLine(app.sink)), closedLineOf(ABNORMAL_CLOSE_CODE, '', 0));
    assert.equal(app.fastify.realtime.countConnections(), 0);
  });

  // A kernel takes a large frame in parts: judged after the send, the part it holds back would cut a peer that reads.
  test('a push larger than maxBufferedBytes reaches a peer that reads, whole and uncut: the bound weighs what waits before a send, not the frame itself', async (t) => {
    const handles = [];
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing([]) },
      events: { [BLOB]: BLOB_SCHEMA },
      onOpen: (socket) => handles.push(socket),
    });
    const peer = await connectRaw(app);
    const text = FILLER.repeat(app.fastify.config.realtime.maxBufferedBytes + BLOB_BYTES);

    await waitFor(() => handles.length > 0, 'onOpen to run');

    assert.equal(handles[0].send(BLOB, { text }), true);

    const frame = await peer.nextFrame(isOpcode(OPCODE.TEXT));

    assert.deepEqual(JSON.parse(frame.payload.toString()), { type: BLOB, status: 'success', data: { text } });
    assert.deepEqual([findLogLines(app.sink, SLOW_CLIENT_MESSAGE), app.fastify.realtime.countConnections()], [[], 1]);
  });
});

describe('defineSocket: the close of the app', () => {
  test('fastify.close() sends 1001 SERVICE_UNAVAILABLE_ERROR: a live client closes at once and its onClose runs before the server stops, a peer that never answers is cut at realtime.closeTimeout, and the close resolves then', async (t) => {
    const ends = [];
    const app = await openSocketApp(t, {
      messages: { [PING]: recordedPing([]) },
      onClose: (socket) => ends.push([socket.user.id, app.fastify.server.listening]),
    }, { realtime: { closeTimeout: SHORT_CLOSE_TIMEOUT } });
    const device = createDevice();
    const client = await connect(app, device);
    const peer = await connectRaw(app);
    const { durationMs } = await timeIt(() => app.fastify.close());

    await peer.closed;

    const close = peer.frames.find(isOpcode(OPCODE.CLOSE));
    const closedLines = await waitFor(() => {
      const lines = findLogLines(app.sink, CLOSED_MESSAGE);

      return lines.length === 2 && lines.map((line) => describeClosedLine(line));
    }, 'the close lines of both sockets');

    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.GOING_AWAY, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR));
    assert.deepEqual(close.payload, { code: SOCKET_CLOSE_CODE.GOING_AWAY, reason: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR });
    assert.deepEqual(ends[0], [device.userId, true]);
    assert.deepEqual(closedLines, [client, peer].map(() => closedLineOf(SOCKET_CLOSE_CODE.GOING_AWAY, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 0)));
    assert.ok(durationMs >= SHORT_CLOSE_MS - EARLY_MS && durationMs < SHORT_CLOSE_MS + LATE_MS, `the close took ${durationMs} ms`);
  });

  // The socket has left the hub with its close, before the close of the app: the hub still waits for what it runs.
  test('fastify.close() waits for a socket whose page closed while a message ran: the message and onClose end before the close resolves, onClose while the server still listens and before the onClose hooks of the app', async (t) => {
    const events = [];
    const { app, latch } = await openHeldApp(t, events);
    const client = await connect(app);
    const closedOnServer = once(await findServerSocket(app.fastify), 'close');

    client.send({ type: SLOW, id: 's-1' });
    await waitFor(() => events.includes(SLOW_START), 'the slow handler to start');
    await client.close(PEER_CLOSE.code, PEER_CLOSE.reason);
    await closedOnServer;

    assert.equal(app.fastify.realtime.countConnections(), 0);
    assert.equal(await closeWhileHeld(app, latch, events), HUB_WAITING);
    assert.deepEqual(events, [SLOW_START, SLOW_END, [ON_CLOSE, true], APP_ON_CLOSE, APP_CLOSED]);
  });

  test('fastify.close() waits for a socket whose session was revoked while a message ran: the socket closes with 4401 at once, and the message and onClose still end before the close resolves, onClose while the server still listens and before the onClose hooks of the app', async (t) => {
    const events = [];
    const device = createDevice();
    const { app, latch } = await openHeldApp(t, events);
    const client = await connect(app, device);
    const closedOnServer = once(await findServerSocket(app.fastify), 'close');

    client.send({ type: SLOW, id: 's-1' });
    await waitFor(() => events.includes(SLOW_START), 'the slow handler to start');
    app.fastify.realtime.endSession(device.sid, ERROR_CODE.SESSION_REVOKED);

    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));

    await closedOnServer;

    assert.equal(app.fastify.realtime.countConnections(), 0);
    assert.equal(await closeWhileHeld(app, latch, events), HUB_WAITING);
    assert.deepEqual(events, [SLOW_START, SLOW_END, [ON_CLOSE, true], APP_ON_CLOSE, APP_CLOSED]);
    assert.deepEqual(client.frames, []);
  });
});
