import { markSessionsRevoked } from '#core/auth/registry.js';
import { openEventStream } from '#core/realtime/event-stream.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { createSchema } from '#core/schema/create-schema.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { ACCEL_BUFFERING_OFF, HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { readRequestId } from '#root/tests/helper/app.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import {
  assertRefused,
  buildOpenApp,
  issueFor,
  REVOKED,
} from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { ALIVE_MARK, REVOKED_MARK, runInApp } from '#root/tests/helper/session.js';
import { openRawConnection } from '#root/tests/helper/socket.js';
import { readEventStream } from '#root/tests/helper/sse.js';
import { convertStringToMs, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, omit, pick } from '#utils/object.js';
import { formatServerEvent } from '#utils/sse.js';
import assert from 'node:assert/strict';
import { getDefaultHighWaterMark } from 'node:stream';
import { describe, test } from 'node:test';

const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';

const STREAM_URL = '/api/v1/stream-test';
const REVOKING_URL = '/api/v1/stream-test/revoking';

const OWN = Object.freeze({ auth: true });

// A stream is all the route answers: its 200 is a text of its own media type, with no envelope.
const STREAM_SCHEMA = createSchema({ properties: {} })
  .response(HTTP_STATUS.OK, { mediaType: MEDIA_TYPE.EVENT_STREAM })
  .defaultResponses()
  .build();

const ANCHOR_FIELDS = Object.freeze(['id', 'createdAt']);
const RECENT_FIELDS = Object.freeze(['userId', 'id', 'createdAt']);
const EPOCH = new Date(0);

const TITLE = 'A row of the feed';
const BAD_ID = 'not-a-uuid';
const RESET_DATA = '{}';
const CLOSE_BLOCK = freezeDeep({ comments: [], event: REALTIME_EVENT.CLOSE, data: JSON.stringify({ code: ERROR_CODE.SESSION_REVOKED }) });

// How far back a read of a stream looks from its cursor, with the config of the tests: the rows of a test are placed by it.
const OVERLAP_MS = readReplayOverlapMs(createTestConfig());

// The rows of a burst are made this far apart, and a row of a test comes this long before a moment it must precede.
const STEP_MS = 1000;

const REPLAY_MAX_ROWS = 3;
const BURST_ROWS = 8;

// A buffer that a few rows of a large title overflow, and one row of a short title does not.
const MAX_BUFFERED_BYTES = 4096;
const FILLER = 'x';
const LARGE_TITLE = FILLER.repeat(MAX_BUFFERED_BYTES / 2);
const LARGE_ROWS = 3;

// An event the stream may hold alone, and not beside the retry hint an open writes before it.
const FILLING_BYTES = MAX_BUFFERED_BYTES - 1;

// Two events of one and a half high-water marks a stream has by default fill 75% of a buffer of four, and each passes
// that mark alone: past it a PassThrough holds the write of a block it has passed on, and the block counts on both
// sides. Node gives the mark by platform: 16 KiB on Windows, 64 KiB elsewhere.
const DEFAULT_HIGH_WATER_MARK = getDefaultHighWaterMark(false);
const WIDE_MAX_BUFFERED_BYTES = DEFAULT_HIGH_WATER_MARK * 4;
const WIDE_EVENT_BYTES = DEFAULT_HIGH_WATER_MARK * 1.5;
const WIDE_ROWS = 2;

const TICK = '0.05s';
const BEATS = 2;

// A read by windowMs is a look of the catch-up: it is recorded apart from a read of a stream by "since".
const LOOK = 'look';
const FAULT_MESSAGE = 'A read of the feed failed';

// Looks of the catch-up one after another at an even pace, and a row behind the window of a stream by half of it: a look
// an interval after the last one that went through still reaches the row.
const LOOKS = Object.freeze({ catchUpInterval: '0.2s', catchUpSpread: 0 });
const BEHIND_WINDOW_MS = convertStringToMs(LOOKS.catchUpInterval) / 2;

// A session the registry has found alive is asked again at the next check: a mark the test changes is read there.
const SHORT_MEMORY = Object.freeze({ registryMemoryTtl: '0.001s' });

// Below the close of the app, far above what a close that waits for nothing takes.
const STREAM_CLOSE_TIMEOUT = '4s';

const CLOSE_EXPIRED_MESSAGE = 'The close cut the connections that had not ended in time';
const HANDLERS_EXPIRED_MESSAGE = 'The close stopped waiting for the handlers still running';
const SLOW_CLIENT_MESSAGE = 'A stream was cut: its client does not read what it is sent';
const PULL_FAILED_MESSAGE = 'A stream could not read its feed: the next wake or catch-up tries again';
const CATCH_UP_FAILED_MESSAGE = 'The catch-up of the streams failed: the next one looks back from where this one began';
const CAUGHT_UP_MESSAGE = 'The catch-up of the streams found rows they lacked: their wakes were late or lost';

function compareNewestFirst(left, right) {
  return right.createdAt.getTime() - left.createdAt.getTime() || Number(right.id > left.id) - Number(right.id < left.id);
}

function toItem(row) {
  return { id: row.id, title: row.title };
}

function serialize(item) {
  return JSON.stringify(item);
}

function listRows(rows, userId, since) {
  return rows
    .filter((row) => row.userId === userId && row.createdAt >= since)
    .toSorted(compareNewestFirst);
}

// Every read is recorded by name. A read of a name that "faults" counts throws once recorded, as many times as it counts:
// Infinity until the test sets it back to 0.
function recordRead({ calls, faults }, name) {
  calls.push(name);

  if (faults[name] > 0) {
    faults[name] -= 1;

    throw new Error(FAULT_MESSAGE);
  }

  return true;
}

// The rows a test writes, read as the inbox reads its own: those of one user, the newest first, by the moment each was
// made by the clock of the database.
function createFeed(rows, reads, readNow) {
  return Object.freeze({
    event: REALTIME_EVENT.NOTIFICATION,
    findAnchor({ userId, cursorId }) {
      recordRead(reads, 'findAnchor');

      const cursor = rows.find((row) => row.id === cursorId && row.userId === userId);

      return { nowAt: readNow(), cursorAt: cursor?.createdAt ?? null };
    },
    findNewest({ userId }) {
      recordRead(reads, 'findNewest');

      const [newest = null] = listRows(rows, userId, EPOCH);

      return newest && pick(newest, ANCHOR_FIELDS);
    },
    pull({ userId, since, limit }) {
      recordRead(reads, 'pull');

      return listRows(rows, userId, since).slice(0, limit);
    },
    render({ rows: picked }) {
      recordRead(reads, 'render');

      return picked.map((row) => toItem(row));
    },
    findRecent({ userIds, since = null, windowMs = null }) {
      recordRead(reads, since === null ? LOOK : 'findRecent');

      const floor = since ?? new Date(readNow().getTime() - windowMs);

      return rows
        .filter((row) => userIds.includes(row.userId) && row.createdAt >= floor)
        .map((row) => pick(row, RECENT_FIELDS));
    },
  });
}

// The clock of the database may run behind that of the process by lagMs.
function createStubFeed({ lagMs = 0 } = {}) {
  const rows = [];
  const calls = [];
  const faults = {};

  function readNow() {
    return new Date(nowUtc().getTime() - lagMs);
  }

  function add(userId, { ageMs = 0, title = TITLE } = {}) {
    const row = {
      id: uuidv7(),
      userId,
      createdAt: new Date(readNow().getTime() - ageMs),
      title,
    };

    rows.push(row);

    return row;
  }

  return {
    feed: createFeed(rows, { calls, faults }, readNow),
    calls,
    faults,
    add,
  };
}

function countLooks(stub) {
  return stub.calls.filter((name) => name === LOOK).length;
}

function declareStream(fastify, feed, { url = STREAM_URL, preHandler } = {}) {
  fastify.get(url, {
    schema: STREAM_SCHEMA,
    security: OWN,
    compress: false,
    exposeHeadRoute: false,
    ...(preHandler && { preHandler }),
  }, (request, reply) => openEventStream(request, reply, { feed, serialize }));
}

// Redis says every session is alive unless "marks" says otherwise, and the database is down: nothing but the stub feed
// is read.
async function openFeedApp(t, { lagMs, level = 'warn', ...sections } = {}) {
  const sink = createLogSink();
  const fastify = await buildOpenApp(t, { ...sections, logger: { level, stream: sink.stream } });
  const stub = createStubFeed({ lagMs });

  declareStream(fastify, stub.feed);

  return { fastify, stub, sink };
}

function createDevice(userId = uuidv7()) {
  return { userId, sid: uuidv7() };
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

// The answer comes with its head: inject() resolves once the first block of the stream is written.
function startStream(t, fastify, device, { lastEventId, url = STREAM_URL } = {}) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const answering = fastify.inject({
    method: HTTP_METHOD.GET,
    url,
    headers: {
      ...issueFor(fastify, [], device).headers,
      ...(lastEventId !== undefined && { [HEADER.LAST_EVENT_ID]: lastEventId }),
    },
    payloadAsStream: true,
    signal: controller.signal,
  });

  return { answering, leave: () => controller.abort() };
}

async function openStream(t, fastify, device, options) {
  const { answering, leave } = startStream(t, fastify, device, options);
  const response = await answering;

  return { response, reader: readEventStream(response.stream()), leave };
}

async function listen(fastify) {
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return fastify.server.address().port;
}

function toRawRequest(path, headers) {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);

  return [`${HTTP_METHOD.GET} ${path} HTTP/1.1`, 'Host: localhost', ...lines, '', ''].join(CRLF);
}

function waitForBlocks(reader, count, what) {
  return waitFor(() => reader.blocks.length >= count && reader.blocks, what);
}

function describeHead(response) {
  return {
    statusCode: response.statusCode,
    contentType: response.headers[HEADER.CONTENT_TYPE],
    cacheControl: response.headers[HEADER.CACHE_CONTROL],
    accelBuffering: response.headers[HEADER.X_ACCEL_BUFFERING],
  };
}

function eventOf(row) {
  return {
    comments: [],
    id: row.id,
    event: REALTIME_EVENT.NOTIFICATION,
    data: serialize(toItem(row)),
  };
}

function resetOf(id) {
  return {
    comments: [],
    id,
    event: REALTIME_EVENT.RESET,
    data: RESET_DATA,
  };
}

// The block of a row as the stream writes it.
function formatEvent(row) {
  return formatServerEvent({ id: row.id, event: REALTIME_EVENT.NOTIFICATION, data: serialize(toItem(row)) });
}

// A title of single-byte letters that makes the block of its row this many bytes: every id is as long as another.
function makeTitleOfBytes(bytes) {
  return FILLER.repeat(bytes - Buffer.byteLength(formatEvent({ id: uuidv7(), title: '' })));
}

// As many rows as a stream sends in one go, woken together: each comes as an event of its own.
async function sendBatch({ fastify, stub, reader }, userId) {
  const rows = Array.from({ length: REPLAY_MAX_ROWS }, () => stub.add(userId));

  fastify.realtime.wake(userId);
  await reader.waitForEvent((block) => block.id === rows.at(-1).id, 'the event of the last row of the batch');

  return rows;
}

// The hint of an open: reconnectDelay moved by up to reconnectSpread of itself either way.
function readOpenRetryRange({ reconnectDelay, reconnectSpread }) {
  const delayMs = convertStringToMs(reconnectDelay);

  return [Math.round(delayMs * (1 - reconnectSpread)), Math.round(delayMs * (1 + reconnectSpread))];
}

// The hint of a close: reconnectDelay and up to closeReconnectWindow on top.
function readCloseRetryRange({ reconnectDelay, closeReconnectWindow }) {
  const delayMs = convertStringToMs(reconnectDelay);

  return [delayMs, delayMs + convertStringToMs(closeReconnectWindow)];
}

function assertRetry(block, [min, max]) {
  const retryMs = Number(block.retry);

  assert.ok(Number.isInteger(retryMs) && retryMs >= min && retryMs <= max, `the retry hint ${block.retry} is not within ${min}..${max} ms`);
}

// Every slot of the limiter of the hub taken until the test lets go: a read of a stream waits in its queue meanwhile.
function holdLimiter(t, fastify) {
  const held = Promise.withResolvers();

  t.after(() => held.resolve(true));
  Array.from({ length: fastify.config.realtime.dbConcurrency }, () => fastify.realtime.limit(() => held.promise));

  return { release: () => held.resolve(true) };
}

// A read let out of the queue runs a tick later: the limiter is idle once that read has ended too.
function waitForIdleLimiter(fastify) {
  const { limit } = fastify.realtime;

  return waitFor(() => limit.pendingCount === 0 && limit.activeCount === 0, 'the limiter to let every read go');
}

function waitForQueuedRead(fastify) {
  const { realtime } = fastify;

  return waitFor(() => realtime.limit.pendingCount === 1 && realtime.countConnections() === 1, 'the first read to wait in the limiter');
}

describe('openEventStream: the head and the first block', () => {
  test('answers 200 as text/event-stream with no-store, no-transform, X-Accel-Buffering: no and the id of its request, and opens with a retry hint within reconnectDelay and its spread and the id of the newest row of the user, which dispatches no event', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    stub.add(device.userId, { ageMs: OVERLAP_MS * 2 });

    const newest = stub.add(device.userId, { ageMs: STEP_MS });

    stub.add(uuidv7());

    const { response, reader } = await openStream(t, fastify, device);
    const [first] = await waitForBlocks(reader, 1, 'the first block');

    assert.deepEqual(describeHead(response), {
      statusCode: HTTP_STATUS.OK,
      contentType: MEDIA_TYPE.EVENT_STREAM,
      cacheControl: CACHE_CONTROL.NO_STORE_NO_TRANSFORM,
      accelBuffering: ACCEL_BUFFERING_OFF,
    });
    readRequestId(response);
    assert.deepEqual(omit(first, ['retry']), { comments: [], id: newest.id });
    assertRetry(first, readOpenRetryRange(fastify.config.realtime));
    assert.deepEqual(reader.events(), []);
  });

  test('opens a feed that has no row of the user with the retry hint alone', async (t) => {
    const { fastify, stub } = await openFeedApp(t);

    stub.add(uuidv7());

    const { reader } = await openStream(t, fastify, createDevice());
    const [first] = await waitForBlocks(reader, 1, 'the first block');

    assert.deepEqual(omit(first, ['retry']), { comments: [] });
    assertRetry(first, readOpenRetryRange(fastify.config.realtime));
  });
});

describe('openEventStream: what a stream sends', () => {
  test('a fresh connect sends nothing of the window the page has read, and a row made later comes after a wake as one event, its id that of the row and its data the serialized item', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    stub.add(device.userId, { ageMs: OVERLAP_MS / 2 });
    stub.add(device.userId, { ageMs: STEP_MS });

    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);

    assert.deepEqual(await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row'), eventOf(later));
    assert.deepEqual(reader.events(), [eventOf(later)]);
  });

  // By the clock of the process, the window would start an overlap later: a row the page has read would come again, and
  // one committed late would be skipped.
  test('a fresh connect places its window by the moment of the database, behind that of the process: a row the page has read does not come, and one committed after the open but made before it does', async (t) => {
    const { fastify, stub } = await openFeedApp(t, { lagMs: OVERLAP_MS });
    const device = createDevice();

    stub.add(device.userId, { ageMs: OVERLAP_MS - STEP_MS });

    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const late = stub.add(device.userId, { ageMs: OVERLAP_MS / 2 });

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === late.id, 'the event of the row committed late');

    assert.deepEqual(reader.events(), [eventOf(late)]);
  });

  test('a fresh connect keeps its cursor at the moment of the database, not at an older row of the window it marks: a row just behind the window, which the page has read, does not come with a newer row', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    stub.add(device.userId, { ageMs: STEP_MS * 3 });
    stub.add(device.userId, { ageMs: OVERLAP_MS + STEP_MS * 2 });

    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(reader.events(), [eventOf(later)]);
  });

  test('an id of the feed replays the rows after it oldest first, with a row inside the overlap made before it, and neither the row of the id, one older than the overlap nor one it has sent', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    stub.add(device.userId, { ageMs: OVERLAP_MS * 3 });

    const late = stub.add(device.userId, { ageMs: OVERLAP_MS + OVERLAP_MS / 2 });
    const cursor = stub.add(device.userId, { ageMs: OVERLAP_MS });
    const after = [stub.add(device.userId, { ageMs: OVERLAP_MS / 2 }), stub.add(device.userId, { ageMs: STEP_MS })];
    const { reader } = await openStream(t, fastify, device, { lastEventId: cursor.id });
    const replayed = [late, ...after].map((row) => eventOf(row));

    await waitFor(() => reader.events().length >= replayed.length, 'the replay');

    const [first] = reader.blocks;
    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(omit(first, ['retry']), { comments: [] });
    assertRetry(first, readOpenRetryRange(fastify.config.realtime));
    assert.deepEqual(reader.events(), [...replayed, eventOf(later)]);
  });

  test('an id that is no UUID, one the feed does not know and one of a row of another user each get a reset with the id of the newest row and data {}, and go on as a fresh connect', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    stub.add(device.userId, { ageMs: STEP_MS * 2 });

    const newest = stub.add(device.userId, { ageMs: STEP_MS });
    const foreign = stub.add(uuidv7());
    const streams = await Promise.all([BAD_ID, uuidv7(), foreign.id].map((lastEventId) => openStream(t, fastify, device, { lastEventId })));
    const firsts = (await Promise.all(streams.map(({ reader }) => waitForBlocks(reader, 1, 'the first block')))).map(([first]) => first);
    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await Promise.all(streams.map(({ reader }) => reader.waitForEvent((block) => block.id === later.id, 'the event of the later row')));

    assert.deepEqual(firsts.map((first) => omit(first, ['retry'])), streams.map(() => resetOf(newest.id)));
    firsts.forEach((first) => assertRetry(first, readOpenRetryRange(fastify.config.realtime)));
    assert.deepEqual(streams.map(({ reader }) => reader.events().map((block) => omit(block, ['retry']))), streams.map(() => [resetOf(newest.id), eventOf(later)]));
  });

  test('an unknown id on a feed that has no row of the user gets a reset with an empty id, which clears the one the browser keeps', async (t) => {
    const { fastify } = await openFeedApp(t);
    const { reader } = await openStream(t, fastify, createDevice(), { lastEventId: uuidv7() });
    const [first] = await waitForBlocks(reader, 1, 'the first block');

    assert.deepEqual(omit(first, ['retry']), resetOf(''));
  });

  test('more than replayMaxRows rows to replay give one reset with the id of the newest row, and no row of that window comes later: a newer row comes alone', async (t) => {
    const { fastify, stub } = await openFeedApp(t, { realtime: { replayMaxRows: REPLAY_MAX_ROWS } });
    const device = createDevice();
    const cursor = stub.add(device.userId, { ageMs: OVERLAP_MS });
    const burst = Array.from({ length: BURST_ROWS }, (value, index) => stub.add(device.userId, { ageMs: OVERLAP_MS - (index + 1) * STEP_MS }));
    const { reader } = await openStream(t, fastify, device, { lastEventId: cursor.id });

    await reader.waitForEvent((block) => block.event === REALTIME_EVENT.RESET, 'the reset');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(reader.events(), [resetOf(burst.at(-1).id), eventOf(later)]);
    assert.equal(reader.blocks.length, 3);
  });

  test('a burst over replayMaxRows whose read of the window fails marks none of its rows sent: the next wake gives the reset with the id of the newest row of the burst, and a newer row comes alone', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { realtime: { replayMaxRows: REPLAY_MAX_ROWS } });
    const device = createDevice();
    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');
    stub.faults.findRecent = 1;

    const burst = Array.from({ length: REPLAY_MAX_ROWS + 1 }, () => stub.add(device.userId));

    fastify.realtime.wake(device.userId);
    await waitFor(() => findLogLines(sink, PULL_FAILED_MESSAGE).length > 0, 'the pull of the burst to fail');
    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.event === REALTIME_EVENT.RESET, 'the reset');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(reader.events(), [resetOf(burst.at(-1).id), eventOf(later)]);
    assert.equal(findLogLines(sink, PULL_FAILED_MESSAGE).length, 1);
  });

  test('a row made before more than replayMaxRows rows the stream has sent, and committed after them, still comes: a read counts the sent rows in its limit', async (t) => {
    const { fastify, stub } = await openFeedApp(t, { realtime: { replayMaxRows: REPLAY_MAX_ROWS } });
    const device = createDevice();
    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const first = await sendBatch({ fastify, stub, reader }, device.userId);
    const second = await sendBatch({ fastify, stub, reader }, device.userId);
    const late = stub.add(device.userId, { ageMs: STEP_MS * 5 });
    const control = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === control.id, 'the event of the control row');

    assert.deepEqual(reader.events(), [...first, ...second, late, control].map((row) => eventOf(row)));
  });

  test('a replay whose events would not fit maxBufferedBytes is a reset with the id of the newest row, not a cut: the stream goes on, and a newer row comes alone', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { realtime: { maxBufferedBytes: MAX_BUFFERED_BYTES } });
    const device = createDevice();
    const cursor = stub.add(device.userId, { ageMs: OVERLAP_MS });
    const large = Array.from({ length: LARGE_ROWS }, (value, index) => stub.add(device.userId, { ageMs: OVERLAP_MS - (index + 1) * STEP_MS, title: LARGE_TITLE }));
    const { reader } = await openStream(t, fastify, device, { lastEventId: cursor.id });

    await reader.waitForEvent((block) => block.event === REALTIME_EVENT.RESET, 'the reset');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(reader.events(), [resetOf(large.at(-1).id), eventOf(later)]);
    assert.equal(reader.isEnded, false);
    assert.deepEqual(findLogLines(sink, SLOW_CLIENT_MESSAGE), []);
  });

  test('a replay whose event fits maxBufferedBytes alone, but not beside the retry hint the stream holds before it, is a reset, not a cut: the stream answers 200 and goes on, and a newer row comes alone', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { realtime: { maxBufferedBytes: MAX_BUFFERED_BYTES } });
    const device = createDevice();
    const cursor = stub.add(device.userId, { ageMs: OVERLAP_MS });
    const filling = stub.add(device.userId, { ageMs: STEP_MS, title: makeTitleOfBytes(FILLING_BYTES) });

    assert.equal(Buffer.byteLength(formatEvent(filling)), FILLING_BYTES);

    const { response, reader } = await openStream(t, fastify, device, { lastEventId: cursor.id });

    await reader.waitForEvent((block) => block.event === REALTIME_EVENT.RESET, 'the reset');

    const later = stub.add(device.userId);

    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.equal(response.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(reader.events(), [resetOf(filling.id), eventOf(later)]);
    assert.equal(reader.isEnded, false);
    assert.deepEqual(findLogLines(sink, SLOW_CLIENT_MESSAGE), []);
  });

  test('a replay whose events each pass the high-water mark a stream has by default, and together fill most of maxBufferedBytes, comes whole: the stream counts each byte it holds once, and neither resets nor cuts', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { realtime: { maxBufferedBytes: WIDE_MAX_BUFFERED_BYTES } });
    const device = createDevice();
    const cursor = stub.add(device.userId, { ageMs: OVERLAP_MS });
    const wide = Array.from({ length: WIDE_ROWS }, (value, index) => stub.add(device.userId, { ageMs: OVERLAP_MS - (index + 1) * STEP_MS, title: makeTitleOfBytes(WIDE_EVENT_BYTES) }));

    const { response, reader } = await openStream(t, fastify, device, { lastEventId: cursor.id });

    await waitFor(() => reader.events().length >= WIDE_ROWS, 'the replay');

    assert.equal(response.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(reader.events(), wide.map((row) => eventOf(row)));
    assert.equal(reader.isEnded, false);
    assert.deepEqual(findLogLines(sink, SLOW_CLIENT_MESSAGE), []);
  });

  test('writes a comment every heartbeatInterval, which dispatches no event', async (t) => {
    const { fastify } = await openFeedApp(t, { realtime: { heartbeatInterval: TICK } });
    const { reader } = await openStream(t, fastify, createDevice());
    const beats = await waitFor(() => {
      const comments = reader.blocks.filter((block) => block.comments.length > 0);

      return comments.length >= BEATS && comments;
    }, 'the beats');

    assert.deepEqual(beats.slice(0, BEATS), Array.from({ length: BEATS }, () => ({ comments: [''] })));
    assert.deepEqual(reader.events(), []);
  });
});

describe('openEventStream: the session', () => {
  test('a session revoked between the check of its request and the open is refused with 401 SESSION_REVOKED and the Bearer challenge: no stream is opened and nothing is read', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const device = createDevice();

    declareStream(fastify, stub.feed, {
      url: REVOKING_URL,
      preHandler: (request) => markSessionsRevoked([request.session.id]),
    });

    const response = await fastify.inject({ url: REVOKING_URL, headers: issueFor(fastify, [], device).headers });

    assertRefused([response], REVOKED);
    assert.deepEqual(stub.calls, []);
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('a revocation of the session ends its stream with event close and data {"code":"SESSION_REVOKED"}, while a stream of another session of the user goes on', async (t) => {
    const { fastify, stub } = await openFeedApp(t);
    const revoked = createDevice();
    const kept = createDevice(revoked.userId);
    const [closing, going] = await Promise.all([revoked, kept].map((device) => openStream(t, fastify, device)));

    await Promise.all([closing, going].map(({ reader }) => waitForBlocks(reader, 1, 'the first block')));
    await runInApp(fastify, () => markSessionsRevoked([revoked.sid]));
    await closing.reader.waitForEnd('the end of the stream of the revoked session');

    const later = stub.add(revoked.userId);

    fastify.realtime.wake(revoked.userId);
    await going.reader.waitForEvent((block) => block.id === later.id, 'the event of the later row');

    assert.deepEqual(closing.reader.events(), [CLOSE_BLOCK]);
    assert.deepEqual(closing.reader.blocks.at(-1), CLOSE_BLOCK);
    assert.deepEqual(going.reader.events(), [eventOf(later)]);
    assert.equal(fastify.realtime.countConnections(), 1);
  });

  test('a pull that finds the session revoked, by a mark "0" in Redis, ends the stream with the same close event', async (t) => {
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const { fastify, stub } = await openFeedApp(t, { marks: mark.marks, auth: SHORT_MEMORY });
    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');
    mark.value = REVOKED_MARK;
    stub.add(device.userId);
    fastify.realtime.wake(device.userId);
    await reader.waitForEnd('the end of the stream of the revoked session');

    assert.deepEqual(reader.events(), [CLOSE_BLOCK]);
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('a check of the session that answers 503, with no mark in Redis and the database away, keeps the stream and sends nothing: a row made meanwhile comes once a check passes', async (t) => {
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const { fastify, stub, sink } = await openFeedApp(t, { marks: mark.marks, auth: SHORT_MEMORY });
    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');
    mark.value = null;

    const row = stub.add(device.userId);
    const { readCount } = mark;

    fastify.realtime.wake(device.userId);
    await waitFor(() => mark.readCount > readCount, 'the check of the pull');
    // The pulls of a stream run one at a time: the check of the next one means the one before has ended.
    fastify.realtime.wake(device.userId);
    await waitFor(() => mark.readCount > readCount + 1, 'the check of the next pull');

    assert.deepEqual([reader.events(), stub.calls.includes('pull'), reader.isEnded], [[], false, false]);
    assert.equal(fastify.realtime.countConnections(), 1);

    mark.value = ALIVE_MARK;
    fastify.realtime.wake(device.userId);
    await reader.waitForEvent((block) => block.id === row.id, 'the event of the row');

    assert.deepEqual(reader.events(), [eventOf(row)]);
    assert.deepEqual(findLogLines(sink, PULL_FAILED_MESSAGE), []);
  });

  test('a pull checks its session in a slot of the limiter of the hub, as it reads its feed: while every slot is taken the check waits and asks nobody, and once one is free it runs and the row comes', async (t) => {
    const device = createDevice();
    const mark = createCountedMark(device.sid);
    const { fastify, stub } = await openFeedApp(t, { marks: mark.marks, auth: SHORT_MEMORY });
    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const limiter = holdLimiter(t, fastify);
    const row = stub.add(device.userId);
    const { readCount } = mark;
    const callCount = stub.calls.length;

    fastify.realtime.wake(device.userId);
    await waitFor(() => fastify.realtime.limit.pendingCount === 1, 'the pull to wait in the limiter');

    assert.deepEqual([mark.readCount, stub.calls.slice(callCount)], [readCount, []]);

    limiter.release();
    await reader.waitForEvent((block) => block.id === row.id, 'the event of the row');

    assert.ok(mark.readCount > readCount, 'the check of the session did not run once a slot was free');
    assert.deepEqual(reader.events(), [eventOf(row)]);
  });
});

describe('openEventStream: the catch-up', () => {
  // A look that fails leaves the next one to look back from where the last one that went through began: the window of
  // that one reaches past the window of a stream opened meanwhile.
  test('a row behind the window of a stream, though inside that of a look of the catch-up, is none the stream lacks: the look pulls nothing and writes no line of rows found', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { level: 'info', realtime: LOOKS });
    const device = createDevice();

    stub.faults[LOOK] = Infinity;
    await openStream(t, fastify, createDevice());
    await waitFor(() => findLogLines(sink, CATCH_UP_FAILED_MESSAGE).length > 0, 'a look of the catch-up to fail');
    stub.add(device.userId, { ageMs: OVERLAP_MS + BEHIND_WINDOW_MS });

    const { reader } = await openStream(t, fastify, device);

    await waitForBlocks(reader, 1, 'the first block');

    const lookCount = countLooks(stub);

    stub.faults[LOOK] = 0;
    // The looks run one at a time: the second one from here begins once the first, which has seen the stream, has ended.
    await waitFor(() => countLooks(stub) >= lookCount + 2, 'a look over the stream to end');

    assert.deepEqual(findLogLines(sink, CAUGHT_UP_MESSAGE), []);
    assert.equal(stub.calls.includes('pull'), false);
    assert.deepEqual(reader.events(), []);
  });
});

describe('openEventStream: leaving and closing', () => {
  test('a client that leaves takes its stream out of the hub', async (t) => {
    const { fastify } = await openFeedApp(t);
    const { reader, leave } = await openStream(t, fastify, createDevice());

    await waitForBlocks(reader, 1, 'the first block');

    assert.equal(fastify.realtime.countConnections(), 1);

    leave();
    await waitFor(() => fastify.realtime.countConnections() === 0, 'the stream to leave the hub');
  });

  // Over a socket: inject() has no connection to tear down, and its answer, gone before its head, never tells Fastify it
  // has ended.
  test('a client that leaves while the first read of its stream waits in the limiter takes the stream out of the hub at once: the read never reaches the feed, and the handler does not hold the close', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t);
    const limiter = holdLimiter(t, fastify);
    const connection = await openRawConnection(await listen(fastify));

    await connection.write(toRawRequest(STREAM_URL, issueFor(fastify, [], createDevice()).headers));
    await waitForQueuedRead(fastify);
    connection.socket.destroy();
    await connection.closed;
    await waitFor(() => fastify.realtime.countConnections() === 0, 'the stream to leave the hub');
    limiter.release();
    await waitForIdleLimiter(fastify);

    const { durationMs } = await timeIt(() => fastify.close());

    assert.deepEqual(stub.calls, []);
    assert.ok(durationMs < convertStringToMs(fastify.config.app.closeTimeout) / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, HANDLERS_EXPIRED_MESSAGE), []);
  });

  test('fastify.close() ends the stream with a retry hint within reconnectDelay and closeReconnectWindow, long before the deadline of the app', async (t) => {
    const { fastify, sink } = await openFeedApp(t);
    const { reader } = await openStream(t, fastify, createDevice());

    await waitForBlocks(reader, 1, 'the first block');

    const { durationMs } = await timeIt(() => fastify.close());

    await reader.waitForEnd();

    const last = reader.blocks.at(-1);

    assert.equal(reader.blocks.length, 2);
    assert.deepEqual(omit(last, ['retry']), { comments: [] });
    assertRetry(last, readCloseRetryRange(fastify.config.realtime));
    assert.ok(durationMs < convertStringToMs(fastify.config.app.closeTimeout) / 2, `the close took ${durationMs} ms`);
    assert.deepEqual([...findLogLines(sink, CLOSE_EXPIRED_MESSAGE), ...findLogLines(sink, HANDLERS_EXPIRED_MESSAGE)], []);
  });

  test('a stream whose first read still waits in the limiter is ended by fastify.close() at once: it answers the retry hint of the close, the close does not wait for realtime.closeTimeout, and the read never reaches the feed', async (t) => {
    const { fastify, stub, sink } = await openFeedApp(t, { realtime: { closeTimeout: STREAM_CLOSE_TIMEOUT } });
    const limiter = holdLimiter(t, fastify);
    const { answering } = startStream(t, fastify, createDevice());

    await waitForQueuedRead(fastify);

    const { durationMs } = await timeIt(() => fastify.close());
    const response = await answering;
    const reader = readEventStream(response.stream());

    await reader.waitForEnd();
    limiter.release();
    await waitForIdleLimiter(fastify);

    assert.deepEqual(describeHead(response), {
      statusCode: HTTP_STATUS.OK,
      contentType: MEDIA_TYPE.EVENT_STREAM,
      cacheControl: CACHE_CONTROL.NO_STORE_NO_TRANSFORM,
      accelBuffering: ACCEL_BUFFERING_OFF,
    });
    assert.equal(reader.blocks.length, 1);
    assert.deepEqual(omit(reader.blocks[0], ['retry']), { comments: [] });
    assertRetry(reader.blocks[0], readCloseRetryRange(fastify.config.realtime));
    assert.ok(durationMs < convertStringToMs(STREAM_CLOSE_TIMEOUT) / 2, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, CLOSE_EXPIRED_MESSAGE), []);
    assert.deepEqual(stub.calls, []);
  });
});
