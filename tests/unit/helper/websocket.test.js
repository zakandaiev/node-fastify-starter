import { createRawServer } from '#root/tests/helper/net.js';
import {
  encodeClientFrame,
  OPCODE,
  openSocket,
  readServerFrames,
  upgradeRaw,
} from '#root/tests/helper/websocket.js';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';

const ECHO_PATH = '/echo';
const CLOSE_PATH = '/close';
const PRIVATE_PATH = '/private';

const CLOSE_CODE = 4401;
const CLOSE_REASON = 'SESSION_REVOKED';
const NO_STATUS_CODE = 1005;
const ABNORMAL_CODE = 1006;

const ORIGIN = 'http://app.example';
const COOKIE = 'sid=abc; other=1';
const GREETING_WITHOUT_HEADERS = Object.freeze({ origin: null, cookie: null });
const GREETING = Object.freeze({ origin: ORIGIN, cookie: COOKIE });

// One payload in each length form: the 7 bits alone, then a length in 2 and in 8 more bytes.
const PAYLOAD_SIZES = Object.freeze([10, 300, 70000]);
const FRAME_HEADS = Object.freeze([
  [0x82, 0x80 + 10],
  [0x82, 0x80 + 126, 0x01, 0x2c],
  [0x82, 0x80 + 127, 0, 0, 0, 0, 0, 0x01, 0x11, 0x70],
]);
const MASK_BYTES = 4;

const SHORT_WAIT_MS = 50;

async function refuse() {
  throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
}

function greetAndEcho(socket, request) {
  const { origin = null, cookie = null } = request.headers;

  socket.send(JSON.stringify({ origin, cookie }));
  socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
}

function closeAtOnce(socket) {
  socket.close(CLOSE_CODE, CLOSE_REASON);
}

// The default of the plugin only sends a close: a raw client that never answers it would hold the close of the app for
// the 30 s of ws.
function cutClients(done) {
  this.websocketServer.clients.forEach((client) => client.terminate());
  done();
}

async function listenApp(t) {
  const fastify = Fastify();

  t.after(() => fastify.close());
  await fastify.register(websocket, { preClose: cutClients });
  fastify.get(ECHO_PATH, { websocket: true }, greetAndEcho);
  fastify.get(CLOSE_PATH, { websocket: true }, closeAtOnce);
  fastify.get(PRIVATE_PATH, { websocket: true, onRequest: refuse }, greetAndEcho);
  await fastify.listen({ host: LOOPBACK, port: 0 });

  const { port } = fastify.server.address();

  return { port, toUrl: (path) => `ws://${LOOPBACK}:${port}${path}` };
}

function isOpcode(opcode) {
  return (frame) => frame.opcode === opcode;
}

describe('encodeClientFrame and readServerFrames', () => {
  test('mask a client frame in each length form and read it back', () => {
    PAYLOAD_SIZES.forEach((size, index) => {
      const payload = randomBytes(size);
      const frame = encodeClientFrame(payload, { opcode: OPCODE.BINARY });
      const head = FRAME_HEADS[index];

      assert.deepEqual([...frame.subarray(0, head.length)], head);
      assert.equal(frame.length, head.length + MASK_BYTES + size);
      assert.deepEqual(readServerFrames(frame), {
        frames: [{ opcode: OPCODE.BINARY, isFinal: true, payload }],
        rest: Buffer.alloc(0),
      });
    });
  });

  test('reads unmasked frames as a server writes them, and keeps a frame not yet whole as the rest', () => {
    const bytes = Buffer.concat([
      Buffer.from([0x81, 0x02, 0x68, 0x69]),
      Buffer.from([0x89, 0x00]),
      Buffer.from([0x81, 0x7e, 0x00, 0x82]),
      Buffer.alloc(130, 'z'),
    ]);
    const expected = [
      { opcode: OPCODE.TEXT, isFinal: true, payload: Buffer.from('hi') },
      { opcode: OPCODE.PING, isFinal: true, payload: Buffer.alloc(0) },
      { opcode: OPCODE.TEXT, isFinal: true, payload: Buffer.alloc(130, 'z') },
    ];

    assert.deepEqual(readServerFrames(bytes), { frames: expected, rest: Buffer.alloc(0) });

    Array.from({ length: bytes.length - 1 }, (_, index) => index + 1).forEach((cut) => {
      const first = readServerFrames(bytes.subarray(0, cut));
      const second = readServerFrames(Buffer.concat([first.rest, bytes.subarray(cut)]));

      assert.deepEqual([...first.frames, ...second.frames], expected, `cut at ${cut}`);
      assert.equal(second.rest.length, 0);
    });
  });

  test('reads the code and the reason of a close frame, and a close without a code as 1005', () => {
    const bytes = Buffer.concat([
      encodeClientFrame({ code: CLOSE_CODE, reason: CLOSE_REASON }, { opcode: OPCODE.CLOSE }),
      encodeClientFrame('', { opcode: OPCODE.CLOSE }),
    ]);

    assert.deepEqual(readServerFrames(bytes).frames, [
      { opcode: OPCODE.CLOSE, isFinal: true, payload: { code: CLOSE_CODE, reason: CLOSE_REASON } },
      { opcode: OPCODE.CLOSE, isFinal: true, payload: { code: NO_STATUS_CODE, reason: '' } },
    ]);
  });

  test('keeps the final bit and the opcode of the fragments of a message', () => {
    const bytes = Buffer.concat([
      encodeClientFrame('frag', { isFinal: false }),
      encodeClientFrame('ment', { opcode: OPCODE.CONTINUATION }),
    ]);

    assert.deepEqual(readServerFrames(bytes).frames, [
      { opcode: OPCODE.TEXT, isFinal: false, payload: Buffer.from('frag') },
      { opcode: OPCODE.CONTINUATION, isFinal: true, payload: Buffer.from('ment') },
    ]);
  });
});

describe('openSocket', () => {
  test('passes the headers it is given, sends JSON text and collects the frames: a text that is not JSON stays text', async (t) => {
    const { toUrl } = await listenApp(t);
    const client = openSocket(toUrl(ECHO_PATH), { headers: { origin: ORIGIN, cookie: COOKIE } });
    const bare = openSocket(toUrl(ECHO_PATH));

    t.after(() => Promise.all([client.terminate(), bare.terminate()]));

    assert.equal(await client.opened, true);

    client.send({ type: 'ping', id: 'a1' });
    client.sendRaw('plain text');

    assert.equal(await client.nextFrame((frame) => frame === 'plain text'), 'plain text');
    assert.deepEqual(client.frames, [GREETING, { type: 'ping', id: 'a1' }, 'plain text']);
    assert.deepEqual(await client.nextFrame(), GREETING);
    assert.deepEqual(await bare.nextFrame(), GREETING_WITHOUT_HEADERS);
  });

  test('rejects a wait whose predicate throws, or that nothing ends in time; terminate() may run more than once', async (t) => {
    const { toUrl } = await listenApp(t);
    const client = openSocket(toUrl(ECHO_PATH));

    t.after(() => client.terminate());
    await client.nextFrame();

    await assert.rejects(client.nextFrame((frame) => frame.data.id), TypeError);
    await assert.rejects(client.nextFrame(() => false, { timeoutMs: SHORT_WAIT_MS }), /^Error: No frame matched within 50 ms$/);

    const [first, second] = await Promise.all([client.terminate(), client.terminate()]);

    assert.deepEqual(first, { code: NO_STATUS_CODE, reason: '', wasClean: true });
    assert.equal(second, first);
  });

  test('resolves closed with the code and the reason the server closed with, and ends every wait for a frame', async (t) => {
    const { toUrl } = await listenApp(t);
    const client = openSocket(toUrl(CLOSE_PATH));

    t.after(() => client.terminate());

    assert.equal(await client.opened, true);
    assert.deepEqual(await client.closed, { code: CLOSE_CODE, reason: CLOSE_REASON, wasClean: true });
    await assert.rejects(client.nextFrame(), /^Error: The connection closed with 4401 "SESSION_REVOKED" before a frame matched$/);
  });

  test('resolves closed with 1006 for a refused handshake, and rejects opened only once it is awaited', async (t) => {
    const { toUrl } = await listenApp(t);
    const client = openSocket(toUrl(PRIVATE_PATH));

    t.after(() => client.terminate());

    assert.deepEqual(await client.closed, { code: ABNORMAL_CODE, reason: '', wasClean: false });

    // A turn of the loop: a rejection nobody holds would surface there and fail the test.
    await setImmediate();
    await assert.rejects(client.opened, /^Error: The socket closed with 1006 before it opened$/);
  });
});

describe('upgradeRaw', () => {
  test('resolves with the refusal of a hook once the server has ended the connection with a FIN', async (t) => {
    const { port } = await listenApp(t);
    const answer = await upgradeRaw(port, { path: PRIVATE_PATH });

    assert.equal(answer.statusCode, 401);
    assert.deepEqual(JSON.parse(answer.body), { statusCode: 401, error: 'Unauthorized', message: 'Unauthorized' });
    assert.equal(answer.isEnded, true);
  });

  test('upgrades with the headers it is given, writes masked frames in each length form and gets the pong to a ping', async (t) => {
    const { port } = await listenApp(t);
    const live = await upgradeRaw(port, { path: ECHO_PATH, headers: { Origin: ORIGIN, Cookie: COOKIE } });
    const texts = PAYLOAD_SIZES.map((size) => 'x'.repeat(size));

    t.after(() => live.destroy());

    assert.equal(live.statusCode, 101);

    await live.write(Buffer.concat(texts.map((text) => encodeClientFrame(text))));
    await live.send('are you there', { opcode: OPCODE.PING });

    assert.deepEqual(await live.nextFrame(isOpcode(OPCODE.PONG)), { opcode: OPCODE.PONG, isFinal: true, payload: Buffer.from('are you there') });

    const [greeting, ...echoes] = live.frames.filter(isOpcode(OPCODE.TEXT)).map((frame) => frame.payload.toString());

    assert.deepEqual(JSON.parse(greeting), GREETING);
    assert.deepEqual(echoes, texts);
  });

  test('reads the close frame of the server, and tells the FIN that ends the connection once the close is answered', async (t) => {
    const { port } = await listenApp(t);
    const live = await upgradeRaw(port, { path: CLOSE_PATH });

    t.after(() => live.destroy());

    const close = await live.nextFrame(isOpcode(OPCODE.CLOSE));

    assert.deepEqual(close.payload, { code: CLOSE_CODE, reason: CLOSE_REASON });
    assert.equal(live.isEnded, false);

    await live.send({ code: CLOSE_CODE }, { opcode: OPCODE.CLOSE });
    await live.closed;

    assert.equal(live.isEnded, true);
    await assert.rejects(live.nextFrame(isOpcode(OPCODE.TEXT)), /^Error: The connection closed after a FIN before a frame matched$/);
  });

  test('rejects a 101 whose accept does not answer the key', async (t) => {
    const { port } = await createRawServer(t, () => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n');

    await assert.rejects(upgradeRaw(port), /the server accepted the key .+ with "wrong"$/);
  });
});
