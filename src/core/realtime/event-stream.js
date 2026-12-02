import { AUTH_CHALLENGE } from '#core/auth/authenticate.js';
import { isSessionAlive, isSessionKnownRevoked } from '#core/auth/registry.js';
import { getContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { ACCEL_BUFFERING_OFF, HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { createEndGate } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { isUuid } from '#utils/id.js';
import { spread } from '#utils/random.js';
import { formatServerEvent, SERVER_EVENT_COMMENT } from '#utils/sse.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';
import { finished, PassThrough } from 'node:stream';

const SIGNATURE = 'openEventStream(request, reply, { feed, serialize })';

const FEED_METHODS = Object.freeze(['findAnchor', 'findNewest', 'pull', 'render', 'findRecent']);

const RESET_DATA = '{}';

// What a read of a stream that has ended gives: the stream stops at once, and the read left behind ends unheard.
const CLOSED = Symbol('closed');

// no-transform: a proxy that compresses or rewrites an answer would hold the events back.
const STREAM_HEADERS = Object.freeze({
  [HEADER.CONTENT_TYPE]: MEDIA_TYPE.EVENT_STREAM,
  [HEADER.CACHE_CONTROL]: CACHE_CONTROL.NO_STORE_NO_TRANSFORM,
  [HEADER.X_ACCEL_BUFFERING]: ACCEL_BUFFERING_OFF,
});

const SLOW_CLIENT_MESSAGE = 'A stream was cut: its client does not read what it is sent';
const STREAM_FAILED_MESSAGE = 'A stream failed';

function assertOptions(request, feed, serialize) {
  const isFeed = isObject(feed)
    && isNonEmptyString(feed.event)
    && FEED_METHODS.every((name) => isFunction(feed[name]));

  if (!isFeed || !isFunction(serialize)) {
    throw new TypeError(`${SIGNATURE} requires a feed with an event and the methods ${FEED_METHODS.join(', ')}, and the serializer of its items`);
  }

  if (!isObject(request.user) || !isObject(request.session)) {
    throw new Error(`${SIGNATURE} serves a signed-in user: its route needs security: { auth: true }`);
  }
}

function readLastEventId(request) {
  const value = request.headers[HEADER.LAST_EVENT_ID];

  return isNonEmptyString(value)
    ? value
    : null;
}

function readBufferedBytes(state) {
  return state.stream.readableLength + state.stream.writableLength + state.raw.writableLength;
}

function stop(state) {
  state.isClosed = true;
  state.hub.remove(state.connection);
  state.ending.end();

  return true;
}

function markClosed(state) {
  stop(state);
  state.closed.resolve(true);

  return true;
}

function destroy(state) {
  markClosed(state);
  state.stream.destroy();
  state.raw.destroy();

  return true;
}

// Into the stream, which keeps what it is given until the answer starts to read it.
function write(state, text) {
  if (state.isClosed || state.stream.destroyed) {
    return false;
  }

  state.stream.write(text);

  if (readBufferedBytes(state) > state.maxBufferedBytes) {
    state.context.log.warn({ realtime: { bufferedBytes: readBufferedBytes(state) } }, SLOW_CLIENT_MESSAGE);
    destroy(state);

    return false;
  }

  return true;
}

// A hint to come back later, and a code that tells the page not to come back at all, go before the end.
function end(state, { code, retryMs } = {}) {
  if (state.isClosed) {
    return false;
  }

  if (retryMs !== undefined) {
    write(state, formatServerEvent({ retry: retryMs }));
  }

  if (code !== undefined) {
    write(state, formatServerEvent({ event: REALTIME_EVENT.CLOSE, data: JSON.stringify({ code }) }));
  }

  stop(state);
  state.stream.end();

  return true;
}

// A read of a stream that has ended, or ends meanwhile, gives CLOSED at once: one that waits in the queue of the hub
// does not hold its handler, nor reach a pool the close has ended.
function untilClosed(state, promise) {
  return state.ending.race(promise);
}

// Every read of a stream that reaches the database, its session check too, takes a slot of the limit of the hub.
function readLimited(state, read) {
  return untilClosed(state, state.hub.limit(() => (state.isClosed ? CLOSED : read())));
}

function remember(state, id, createdAtMs) {
  state.sent.set(id, createdAtMs);
  state.cursorAt = Math.max(state.cursorAt, createdAtMs);

  return true;
}

function rememberRows(state, rows) {
  rows.forEach((row) => remember(state, row.id, row.createdAt.getTime()));

  return true;
}

function prune(state) {
  const floor = state.cursorAt - state.overlapMs;

  state.sent.forEach((createdAtMs, id) => {
    if (createdAtMs < floor) {
      state.sent.delete(id);
    }
  });

  return true;
}

// A row a read sees may have been sent by an earlier one: within the overlap the reads see the same rows again.
function lacks(state, row) {
  return state.isOpened
    && !state.isClosed
    && !state.sent.has(row.id)
    && row.createdAt.getTime() >= state.cursorAt - state.overlapMs;
}

function writeReset(state, newest, retryMs) {
  return write(state, formatServerEvent({
    retry: retryMs,
    id: newest?.id ?? '',
    event: REALTIME_EVENT.RESET,
    data: RESET_DATA,
  }));
}

// Every row of the window from a moment on counts as sent: the page reads its list instead.
async function markWindow(state, since) {
  const rows = await readLimited(state, () => state.feed.findRecent({ userIds: [state.userId], since }));

  return rows === CLOSED
    ? CLOSED
    : rememberRows(state, rows);
}

// More than a stream sends in one go: the page reads its list again, and the stream goes on from the newest row. The
// rows of the window a read of the limit did not reach are marked too, or they would come later as new. Nothing is
// marked before that read has passed: one that fails leaves the rows to the next pull.
async function skipTo(state, rows) {
  const newestAt = Math.max(state.cursorAt, rows[0].createdAt.getTime());
  const windowRows = await readLimited(state, () => state.feed.findRecent({ userIds: [state.userId], since: new Date(newestAt - state.overlapMs) }));

  if (windowRows === CLOSED) {
    return 0;
  }

  rememberRows(state, rows);
  rememberRows(state, windowRows);
  writeReset(state, rows[0]);
  prune(state);

  return 0;
}

function formatItems(state, rows, items) {
  return rows.map((row, index) => formatServerEvent({ id: row.id, event: state.feed.event, data: state.serialize(items[index]) }));
}

// The rows come newest first and go oldest first: the last id a browser keeps is that of the newest row. What would not
// fit the buffer of a stream is a reset, not a cut: the cut would come again with every reconnect.
async function send(state, rows) {
  const unsent = rows.filter((row) => !state.sent.has(row.id));

  if (unsent.length > state.replayMaxRows) {
    return skipTo(state, rows);
  }

  if (!unsent.length) {
    return 0;
  }

  const ordered = unsent.toReversed();
  const items = await readLimited(state, () => state.feed.render({ userId: state.userId, rows: ordered }));

  if (items === CLOSED) {
    return 0;
  }

  const blocks = formatItems(state, ordered, items);
  const bytes = blocks.reduce((sum, block) => sum + Buffer.byteLength(block), readBufferedBytes(state));

  if (bytes > state.maxBufferedBytes) {
    return skipTo(state, rows);
  }

  ordered.forEach((row, index) => {
    if (write(state, blocks[index])) {
      remember(state, row.id, row.createdAt.getTime());
    }
  });
  prune(state);

  return ordered.length;
}

function readNew(state) {
  return readLimited(state, () => state.feed.pull({
    userId: state.userId,
    since: new Date(state.cursorAt - state.overlapMs),
    limit: state.replayMaxRows + state.sent.size + 1,
  }));
}

// Redis and the database both away: the stream stays, and sends nothing until a later pull can tell.
async function readSessionState(state) {
  try {
    return await readLimited(state, () => isSessionAlive(state.sid));
  } catch (error) {
    if (error instanceof AppError && error.code === ERROR_CODE.SERVICE_UNAVAILABLE_ERROR) {
      return null;
    }

    throw error;
  }
}

async function pull(state) {
  if (state.isClosed) {
    return 0;
  }

  const isAlive = await readSessionState(state);

  if (isAlive === false) {
    end(state, { code: ERROR_CODE.SESSION_REVOKED });

    return 0;
  }

  if (isAlive !== true) {
    return 0;
  }

  const rows = await readNew(state);

  return rows === CLOSED
    ? 0
    : send(state, rows);
}

function readRetryMs(realtime) {
  return Math.round(spread(convertStringToMs(realtime.reconnectDelay), realtime.reconnectSpread));
}

// A stream of a page that has just opened starts at the moment of the database: what the page has read is marked sent,
// and the id of the newest row lets a browser that reconnects before the first event replay what it missed.
async function startFresh(state, { nowAt, lastEventId }) {
  const newest = await readLimited(state, () => state.feed.findNewest({ userId: state.userId }));

  if (newest === CLOSED) {
    return 0;
  }

  const retryMs = readRetryMs(state.config.realtime);

  if (lastEventId === null) {
    write(state, formatServerEvent({ retry: retryMs, ...(newest && { id: newest.id }) }));
  } else {
    writeReset(state, newest, retryMs);
  }

  state.cursorAt = nowAt.getTime();

  if ((await markWindow(state, new Date(state.cursorAt - state.overlapMs))) === CLOSED) {
    return 0;
  }

  state.isOpened = true;

  return 0;
}

// An id of the user's own feed replays what came after it; any other, or one the feed no longer has, is a reset.
async function openFeed(state, lastEventId) {
  const cursorId = isUuid(lastEventId)
    ? lastEventId
    : null;
  const anchor = await readLimited(state, () => state.feed.findAnchor({ userId: state.userId, cursorId }));

  if (anchor === CLOSED) {
    return 0;
  }

  if (anchor.cursorAt === null) {
    return startFresh(state, { nowAt: anchor.nowAt, lastEventId });
  }

  write(state, formatServerEvent({ retry: readRetryMs(state.config.realtime) }));
  state.cursorAt = anchor.cursorAt.getTime();
  state.sent.set(cursorId, state.cursorAt);
  state.isOpened = true;

  const rows = await readNew(state);

  return rows === CLOSED
    ? 0
    : send(state, rows);
}

// A response that ends, or a client that leaves, also one that left before the stream was opened.
function watchClose(state) {
  finished(state.raw, () => markClosed(state));
  state.stream.on('error', (err) => state.context.log.debug({ err }, STREAM_FAILED_MESSAGE));

  return true;
}

function createState({
  request,
  reply,
  feed,
  serialize,
  context,
}) {
  const { config } = context;

  return {
    userId: request.user.id,
    sid: request.session.id,
    feed,
    serialize,
    context,
    config,
    hub: context.realtime,
    raw: reply.raw,
    stream: new PassThrough({ highWaterMark: config.realtime.maxBufferedBytes }),
    overlapMs: readReplayOverlapMs(config),
    replayMaxRows: config.realtime.replayMaxRows,
    maxBufferedBytes: config.realtime.maxBufferedBytes,
    cursorAt: 0,
    sent: new Map(),
    isOpened: false,
    isClosed: false,
    ending: createEndGate(CLOSED),
    closed: Promise.withResolvers(),
    connection: null,
  };
}

function toConnection(state) {
  return {
    userId: state.userId,
    sid: state.sid,
    feed: state.feed,
    context: state.context,
    closed: state.closed.promise,
    pull: () => pull(state),
    beat: () => write(state, SERVER_EVENT_COMMENT),
    lacks: (row) => lacks(state, row),
    end: (options) => end(state, options),
    destroy: () => destroy(state),
  };
}

// A stream of server-sent events of one feed of the signed-in user. It reads what is due before its head goes out, so a
// failure of the database is answered with an error, which a browser does not retry by itself. Its route has
// compress: false and exposeHeadRoute: false; the handler returns what this gives.
export async function openEventStream(request, reply, { feed, serialize } = {}) {
  assertOptions(request, feed, serialize);

  const context = getContext();

  if (!context.realtime) {
    throw new Error(`${SIGNATURE} requires the realtime plugin: the context has no hub of streams`);
  }

  if (isSessionKnownRevoked(context, request.session.id)) {
    throw new AppError(ERROR_CODE.SESSION_REVOKED, AUTH_CHALLENGE);
  }

  const state = createState({
    request,
    reply,
    feed,
    serialize,
    context,
  });

  state.connection = toConnection(state);
  watchClose(state);
  await context.realtime.open(state.connection, () => openFeed(state, readLastEventId(request)));
  reply.headers(STREAM_HEADERS);

  return reply.send(state.stream);
}
