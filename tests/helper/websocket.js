/* eslint-disable no-bitwise -- the head of a frame of RFC 6455 is a set of bit fields, and its payload is masked by XOR */
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { openRawConnection, parseRawResponse } from '#root/tests/helper/socket.js';
import { mapKeys } from '#utils/object.js';
import { isObject, isString, parseJsonObject } from '#utils/type.js';
import { createHash, randomBytes } from 'node:crypto';

const LOOPBACK = '127.0.0.1';
const ROOT_PATH = '/';
const CRLF = '\r\n';
const HEAD_END = `${CRLF}${CRLF}`;
const LATIN1 = 'latin1';
const UTF8 = 'utf8';
const BASE64 = 'base64';

const FRAME_TIMEOUT_MS = 5000;

const SWITCHING_PROTOCOLS = 101;
const UPGRADE_HEADER = 'upgrade';
const VERSION_HEADER = 'sec-websocket-version';
const KEY_HEADER = 'sec-websocket-key';
const ACCEPT_HEADER = 'sec-websocket-accept';
const CONNECTION_UPGRADE = 'Upgrade';
const WEBSOCKET_PROTOCOL = 'websocket';
const PROTOCOL_VERSION = '13';
const KEY_BYTES = 16;
const ACCEPT_HASH = 'sha1';

// The server proves it has read the key by hashing it with this GUID of RFC 6455.
const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

const FIN_BIT = 0x80;
const MASK_BIT = 0x80;
const OPCODE_BITS = 0x0f;
const LENGTH_BITS = 0x7f;
const BASE_HEAD_BYTES = 2;
const MASK_BYTES = 4;
const CLOSE_CODE_BYTES = 2;
const BYTE_VALUES = 256;
const NO_STATUS_CODE = 1005;

// A length fits the 7 bits of the second byte, or a marker there tells it follows in 2 or 8 more bytes.
const SHORT_FORM = Object.freeze({ marker: null, maxLength: 125, byteCount: 0 });
const LENGTH_FORMS = Object.freeze([
  SHORT_FORM,
  Object.freeze({ marker: 126, maxLength: 0xffff, byteCount: 2 }),
  Object.freeze({ marker: 127, maxLength: Number.MAX_SAFE_INTEGER, byteCount: 8 }),
]);

const EMPTY_BYTES = Buffer.alloc(0);

function toBigEndian(value, byteCount) {
  return Array.from(
    { length: byteCount },
    (_, index) => Math.floor(value / BYTE_VALUES ** (byteCount - 1 - index)) % BYTE_VALUES,
  );
}

function fromBigEndian(bytes) {
  return bytes.reduce((value, byte) => value * BYTE_VALUES + byte, 0);
}

function applyMask(payload, mask) {
  return Buffer.from(payload.map((byte, index) => byte ^ mask[index % MASK_BYTES]));
}

function encodeClosePayload({ code, reason = '' }) {
  return Buffer.concat([Buffer.from(toBigEndian(code, CLOSE_CODE_BYTES)), Buffer.from(reason, UTF8)]);
}

function decodeClosePayload(payload) {
  return payload.length < CLOSE_CODE_BYTES
    ? { code: NO_STATUS_CODE, reason: '' }
    : { code: fromBigEndian(payload.subarray(0, CLOSE_CODE_BYTES)), reason: payload.subarray(CLOSE_CODE_BYTES).toString(UTF8) };
}

function toPayloadBytes(payload) {
  if (isString(payload)) {
    return Buffer.from(payload, UTF8);
  }

  return isObject(payload)
    ? encodeClosePayload(payload)
    : Buffer.from(payload);
}

// A text, a Buffer, or { code, reason } for a close frame.
export function encodeClientFrame(payload, { opcode = OPCODE.TEXT, isFinal = true } = {}) {
  const data = toPayloadBytes(payload);
  const mask = randomBytes(MASK_BYTES);
  const form = LENGTH_FORMS.find(({ maxLength }) => data.length <= maxLength);
  const head = [
    (isFinal ? FIN_BIT : 0) | opcode,
    MASK_BIT | (form.marker ?? data.length),
    ...toBigEndian(data.length, form.byteCount),
  ];

  return Buffer.concat([Buffer.from(head), mask, applyMask(data, mask)]);
}

function readFrameHead(bytes) {
  if (bytes.length < BASE_HEAD_BYTES) {
    return null;
  }

  const marker = bytes[1] & LENGTH_BITS;
  const form = LENGTH_FORMS.find((item) => item.marker === marker) ?? SHORT_FORM;
  const maskStart = BASE_HEAD_BYTES + form.byteCount;
  const payloadStart = (bytes[1] & MASK_BIT)
    ? maskStart + MASK_BYTES
    : maskStart;

  if (bytes.length < payloadStart) {
    return null;
  }

  const length = form.marker === null
    ? marker
    : fromBigEndian(bytes.subarray(BASE_HEAD_BYTES, maskStart));

  return { maskStart, payloadStart, end: payloadStart + length };
}

function readFrame(bytes) {
  const head = readFrameHead(bytes);

  if (head === null || bytes.length < head.end) {
    return null;
  }

  const { maskStart, payloadStart, end } = head;
  const opcode = bytes[0] & OPCODE_BITS;
  const payload = payloadStart === maskStart
    ? Buffer.from(bytes.subarray(payloadStart, end))
    : applyMask(bytes.subarray(payloadStart, end), bytes.subarray(maskStart, payloadStart));

  return {
    end,
    frame: {
      opcode,
      isFinal: (bytes[0] & FIN_BIT) !== 0,
      payload: opcode === OPCODE.CLOSE
        ? decodeClosePayload(payload)
        : payload,
    },
  };
}

// The frames the bytes hold whole, and the rest that waits for its end. A masked frame is unmasked as well, so what
// encodeClientFrame() writes reads back.
export function readServerFrames(buffer) {
  const frames = [];
  let rest = buffer;
  let read = readFrame(rest);

  while (read !== null) {
    frames.push(read.frame);
    rest = rest.subarray(read.end);
    read = readFrame(rest);
  }

  return { frames, rest };
}

function createFeed() {
  return { frames: [], watchers: new Set(), closeNote: null };
}

function addFrames(feed, frames) {
  feed.frames.push(...frames);
  feed.watchers.forEach((watch) => watch());

  return true;
}

function closeFeed(feed, note) {
  feed.closeNote = note;
  feed.watchers.forEach((watch) => watch());

  return true;
}

function isAnyFrame() {
  return true;
}

// The first frame the predicate takes, received already or later. Once the connection has closed none can come.
function nextFrame(feed, predicate = isAnyFrame, { timeoutMs = FRAME_TIMEOUT_MS } = {}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => settle(new Error(`No frame matched within ${timeoutMs} ms`)), timeoutMs);

  function settle(error, frame) {
    clearTimeout(timer);
    feed.watchers.delete(check);

    if (error) {
      reject(error);
    } else {
      resolve(frame);
    }

    return true;
  }

  // A predicate that throws on a frame of another shape rejects the wait: thrown in a listener, it would end the process.
  function check() {
    try {
      const frame = feed.frames.find(predicate);

      if (frame !== undefined) {
        return settle(null, frame);
      }
    } catch (error) {
      return settle(error);
    }

    return feed.closeNote !== null && settle(new Error(`The connection closed ${feed.closeNote} before a frame matched`));
  }

  feed.watchers.add(check);
  check();

  return promise;
}

async function waitForOpen(firstEvent) {
  const closeEvent = await firstEvent;

  if (closeEvent !== null) {
    throw new Error(`The socket closed with ${closeEvent.code} before it opened`);
  }

  return true;
}

// The WebSocket of Node has no terminate(): close() aborts a handshake still running, and does nothing on a socket that
// is closing or closed already.
function closeSocket(socket, closed, code, reason) {
  socket.close(code, reason);

  return closed;
}

// The WebSocket of Node, which takes headers it is given: without them it sends no Origin and no Cookie. A text frame
// that is not a JSON object stays in "frames" as the text it came as.
export function openSocket(url, { headers } = {}) {
  const socket = new WebSocket(url, { headers });
  const feed = createFeed();
  const firstEvent = Promise.withResolvers();
  const closed = Promise.withResolvers();

  socket.addEventListener('open', () => firstEvent.resolve(null));
  socket.addEventListener('message', ({ data }) => addFrames(feed, [parseJsonObject(data) ?? data]));
  socket.addEventListener('close', ({ code, reason, wasClean }) => {
    const closeEvent = { code, reason, wasClean };

    firstEvent.resolve(closeEvent);
    closeFeed(feed, `with ${code} "${reason}"`);
    closed.resolve(closeEvent);
  });

  return {
    socket,
    frames: feed.frames,
    closed: closed.promise,
    // A getter: a test of a refused handshake awaits "closed" only, and must leave no rejection unhandled.
    get opened() {
      return waitForOpen(firstEvent.promise);
    },
    nextFrame: (predicate, options) => nextFrame(feed, predicate, options),
    send: (value) => socket.send(JSON.stringify(value)),
    sendRaw: (data) => socket.send(data),
    close: (code, reason) => closeSocket(socket, closed.promise, code, reason),
    terminate: () => closeSocket(socket, closed.promise),
  };
}

function toAccept(key) {
  return createHash(ACCEPT_HASH).update(`${key}${ACCEPT_GUID}`).digest(BASE64);
}

function toHandshakeHeaders(port, headers) {
  return {
    [HEADER.HOST]: `${LOOPBACK}:${port}`,
    [HEADER.CONNECTION]: CONNECTION_UPGRADE,
    [UPGRADE_HEADER]: WEBSOCKET_PROTOCOL,
    [VERSION_HEADER]: PROTOCOL_VERSION,
    [KEY_HEADER]: randomBytes(KEY_BYTES).toString(BASE64),
    ...mapKeys(headers, (name) => name.toLowerCase()),
  };
}

function toHandshakeText(path, headers) {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);

  return [`${HTTP_METHOD.GET} ${path} HTTP/1.1`, ...lines, '', ''].join(CRLF);
}

function readHead(reader) {
  const headEnd = reader.pending.indexOf(HEAD_END);

  if (headEnd === -1) {
    return false;
  }

  const bodyStart = headEnd + HEAD_END.length;
  const head = parseRawResponse(reader.pending.subarray(0, bodyStart).toString(LATIN1));

  reader.statusCode = head.statusCode;
  reader.pending = reader.pending.subarray(bodyStart);
  reader.resolveHead(head);

  return true;
}

function receive(reader, chunk) {
  reader.pending = Buffer.concat([reader.pending, chunk]);

  if (reader.statusCode === null && !readHead(reader)) {
    return false;
  }

  if (reader.statusCode !== SWITCHING_PROTOCOLS) {
    return false;
  }

  const { frames, rest } = readServerFrames(reader.pending);

  reader.pending = rest;

  return addFrames(reader.feed, frames);
}

function readUpgrade(connection) {
  const head = Promise.withResolvers();
  const reader = {
    head: head.promise,
    resolveHead: head.resolve,
    statusCode: null,
    pending: EMPTY_BYTES,
    isEnded: false,
    feed: createFeed(),
  };

  connection.socket.on('data', (chunk) => receive(reader, chunk));
  connection.socket.once('end', () => {
    reader.isEnded = true;
  });
  connection.socket.once('close', () => {
    head.resolve(null);
    closeFeed(reader.feed, reader.isEnded ? 'after a FIN' : 'without a FIN');
  });

  return reader;
}

function toLiveConnection(connection, reader, head) {
  return {
    statusCode: head.statusCode,
    headers: head.headers,
    socket: connection.socket,
    frames: reader.feed.frames,
    closed: connection.closed,
    get isEnded() {
      return reader.isEnded;
    },
    write: connection.write,
    send: (payload, options) => connection.write(encodeClientFrame(payload, options)),
    nextFrame: (predicate, options) => nextFrame(reader.feed, predicate, options),
    destroy: () => connection.socket.destroy(),
  };
}

// A handshake by hand. A refusal resolves once the server has closed the connection, with the answer and whether the
// server ended it with a FIN; one it leaves open fails at the deadline of openRawConnection(), as a live one held past it.
export async function upgradeRaw(port, { path = ROOT_PATH, headers = {}, timeoutMs } = {}) {
  const handshake = toHandshakeHeaders(port, headers);
  const connection = await openRawConnection(port, { timeoutMs });
  const reader = readUpgrade(connection);

  await connection.write(toHandshakeText(path, handshake));

  const head = await reader.head;

  if (head?.statusCode !== SWITCHING_PROTOCOLS) {
    return { ...parseRawResponse(await connection.closed), isEnded: reader.isEnded };
  }

  if (head.headers[ACCEPT_HEADER] !== toAccept(handshake[KEY_HEADER])) {
    connection.socket.destroy();

    throw new Error(`upgradeRaw(port, options): the server accepted the key ${handshake[KEY_HEADER]} with "${head.headers[ACCEPT_HEADER]}"`);
  }

  return toLiveConnection(connection, reader, head);
}
