import { runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { chunk } from '#utils/array.js';
import {
  createEndGate,
  isTimeoutError,
  mapSeries,
  pLimit,
  withTimeout,
} from '#utils/async.js';
import { convertStringToMs, convertStringToWholeSeconds } from '#utils/date.js';
import { randomInt, spread } from '#utils/random.js';
import { isFunction, isObject } from '#utils/type.js';

const PULL_FAILED_MESSAGE = 'A stream could not read its feed: the next wake or catch-up tries again';
const CATCH_UP_FAILED_MESSAGE = 'The catch-up of the streams failed: the next one looks back from where this one began';
const CAUGHT_UP_MESSAGE = 'The catch-up of the streams found rows they lacked: their wakes were late or lost';
const WAKE_FAILED_MESSAGE = 'A wake of the streams failed';
const CONNECTION_FAILED_MESSAGE = 'A connection failed to write or to end';
const CLOSE_EXPIRED_MESSAGE = 'The close cut the connections that had not ended in time';

// What a read of the catch-up gives once the close has begun: the catch-up stops, and the read left behind ends unheard.
const CLOSED = Symbol('closed');

const CONNECTION_METHODS = Object.freeze(['pull', 'beat', 'lacks', 'end', 'destroy']);
const MEMBER_METHODS = Object.freeze(['beat', 'end', 'destroy']);

function hasFeed(connection) {
  return connection.feed !== undefined;
}

function listStreams(state) {
  return [...state.all].filter(hasFeed);
}

function assertConnection(connection) {
  const isValid = isObject(connection)
    && CONNECTION_METHODS.every((name) => isFunction(connection[name]))
    && isObject(connection.feed)
    && isObject(connection.context)
    && connection.closed instanceof Promise;

  if (!isValid) {
    throw new TypeError(`A connection of the hub requires a feed, a context, a closed promise and the methods ${CONNECTION_METHODS.join(', ')}`);
  }
}

function assertMember(member) {
  const isValid = isObject(member)
    && MEMBER_METHODS.every((name) => isFunction(member[name]))
    && !hasFeed(member)
    && isObject(member.context)
    && member.closed instanceof Promise;

  if (!isValid) {
    throw new TypeError(`A member of the hub requires a context, a closed promise and the methods ${MEMBER_METHODS.join(', ')}, and no feed: a stream opens with hub.open()`);
  }
}

function addTo(map, key, connection) {
  const connections = map.get(key) ?? new Set();

  connections.add(connection);
  map.set(key, connections);

  return connections;
}

function deleteFrom(map, key, connection) {
  const connections = map.get(key);

  connections?.delete(connection);

  if (connections?.size === 0) {
    map.delete(key);
  }

  return true;
}

function readSchedule(state, connection) {
  if (!state.schedules.has(connection)) {
    state.schedules.set(connection, { running: null, pending: null });
  }

  return state.schedules.get(connection);
}

// A process past its caps refuses the newcomer: an eviction of the oldest would let two pages push each other out for good.
function assertRoom(state, userId) {
  const { realtime } = state.config;

  if (state.isClosing || state.all.size >= realtime.maxConnections) {
    throw new AppError(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR);
  }

  if ((state.byUser.get(userId)?.size ?? 0) >= realtime.maxConnectionsPerUser) {
    throw new AppError(ERROR_CODE.RATE_LIMIT_ERROR, { headers: { [HEADER.RETRY_AFTER]: String(convertStringToWholeSeconds(realtime.reconnectDelay)) } });
  }

  return true;
}

function add(state, connection) {
  assertRoom(state, connection.userId);
  state.all.add(connection);
  addTo(state.byUser, connection.userId, connection);
  addTo(state.bySession, connection.sid, connection);

  return true;
}

// Nothing awaits it: a closed that breaks its contract and rejects is logged here, where it would end the process.
async function forgetWhenSettled(state, connection) {
  try {
    await connection.closed;
  } catch (err) {
    connection.context.log.error({ err }, CONNECTION_FAILED_MESSAGE);
  } finally {
    state.settling.delete(connection);
  }

  return true;
}

// A connection that leaves may still be at work, as a socket whose running message and onClose come after its close:
// the close of the hub waits for it until its closed settles.
function remove(state, connection) {
  if (!state.all.delete(connection)) {
    return false;
  }

  deleteFrom(state.byUser, connection.userId, connection);
  deleteFrom(state.bySession, connection.sid, connection);
  state.settling.add(connection);
  forgetWhenSettled(state, connection);

  return true;
}

// A pull runs in the context of the request that opened its stream, and never rejects: whatever fails is logged there.
async function pullSafely(connection) {
  try {
    return await runInContext(connection.context, () => connection.pull());
  } catch (err) {
    connection.context.log.warn({ err }, PULL_FAILED_MESSAGE);

    return 0;
  }
}

// One pull runs and one waits: a wake that comes while a pull runs needs a pull that starts after it, and every wake
// after that is served by the one that waits. Never rejects.
async function runPull(state, connection, deferred) {
  const schedule = readSchedule(state, connection);

  schedule.running = deferred;
  deferred.resolve(await pullSafely(connection));
  schedule.running = null;
  runPending(state, connection);

  return true;
}

function runPending(state, connection) {
  const schedule = readSchedule(state, connection);
  const next = schedule.pending;

  schedule.pending = null;

  if (next === null) {
    return false;
  }

  if (!state.all.has(connection)) {
    next.resolve(0);

    return false;
  }

  runPull(state, connection, next);

  return true;
}

// Resolves with the number of rows sent by the pull that serves it.
function requestPull(state, connection) {
  if (!state.all.has(connection)) {
    return Promise.resolve(0);
  }

  const schedule = readSchedule(state, connection);

  if (schedule.pending) {
    return schedule.pending.promise;
  }

  const deferred = Promise.withResolvers();

  if (schedule.running) {
    schedule.pending = deferred;
  } else {
    runPull(state, connection, deferred);
  }

  return deferred.promise;
}

// The first pull of a stream sets its cursor and runs as any other: a wake that comes meanwhile waits for it. A failure
// leaves the hub, and reaches the request.
async function open(state, connection, firstPull) {
  assertConnection(connection);

  if (!isFunction(firstPull)) {
    throw new TypeError('hub.open(connection, firstPull) requires a function');
  }

  add(state, connection);

  const schedule = readSchedule(state, connection);
  const deferred = Promise.withResolvers();

  schedule.running = deferred;

  try {
    return await firstPull();
  } catch (error) {
    remove(state, connection);

    throw error;
  } finally {
    deferred.resolve(0);
    schedule.running = null;
    runPending(state, connection);
  }
}

// A member reads no feed, as a socket. The hub calls its beat, end and destroy synchronously and catches only what they
// throw: async work they start is the member's to guard, and its closed must never reject, or the close fails before
// it cuts the rest.
function join(state, member) {
  assertMember(member);

  return add(state, member);
}

// Synchronous and never throws: the bus calls it outside any context, a publish that failed from the stack of a commit.
function wake(state, userId) {
  try {
    [...(state.byUser.get(userId) ?? [])].filter(hasFeed).forEach((connection) => requestPull(state, connection));
  } catch (err) {
    state.log.error({ err }, WAKE_FAILED_MESSAGE);
  }

  return true;
}

function end(state, connection, options) {
  if (!remove(state, connection)) {
    return false;
  }

  try {
    connection.end(options);
  } catch (err) {
    connection.context.log.error({ err }, CONNECTION_FAILED_MESSAGE);
  }

  return true;
}

// For the listener of revoked sessions: synchronous, and never throws.
function endSession(state, sid, code) {
  [...(state.bySession.get(sid) ?? [])].forEach((connection) => end(state, connection, { code }));

  return true;
}

// A connection that fails must not keep the others from their turn.
function runGuarded(connection, method) {
  try {
    connection[method]();
  } catch (err) {
    connection.context.log.error({ err }, CONNECTION_FAILED_MESSAGE);

    return false;
  }

  return true;
}

function beat(state) {
  state.all.forEach((connection) => runGuarded(connection, 'beat'));

  return true;
}

function groupByFeed(connections) {
  const groups = new Map();

  connections.forEach((connection) => {
    const users = groups.get(connection.feed) ?? new Map();

    addTo(users, connection.userId, connection);
    groups.set(connection.feed, users);
  });

  return groups;
}

// The connections a row is missing from: one pull of each is enough, a pull reads all that is new.
function findLacking(users, rows) {
  const lacking = new Map();

  rows.forEach((row) => {
    (users.get(row.userId) ?? []).forEach((connection) => {
      if (connection.lacks(row)) {
        lacking.set(connection, (lacking.get(connection) ?? 0) + 1);
      }
    });
  });

  return lacking;
}

// A read the close overtakes gives CLOSED at once: it does not hold the close, nor reach a pool the close has ended.
function untilClosing(state, promise) {
  return state.ending.race(promise);
}

async function catchUpBatch(state, feed, users, { userIds, windowMs }) {
  const rows = await untilClosing(state, state.limit(() => (state.isClosing ? CLOSED : feed.findRecent({ userIds, windowMs }))));

  if (rows === CLOSED) {
    return 0;
  }

  const lacking = findLacking(users, rows);

  lacking.forEach((count, connection) => requestPull(state, connection));

  return [...lacking.values()].reduce((sum, count) => sum + count, 0);
}

function catchUpFeed(state, feed, users, windowMs) {
  const batches = chunk([...users.keys()], state.config.realtime.catchUpBatchSize);

  return mapSeries(batches, (userIds) => catchUpBatch(state, feed, users, { userIds, windowMs }));
}

// A row a stream lacks at the look is pulled at once. Its wake may only be late, behind the other callbacks of its
// commit, so the line tells of rows found, not of wakes lost.
async function catchUp(state, windowMs) {
  const groups = groupByFeed(listStreams(state));
  const counts = await mapSeries([...groups.entries()], ([feed, users]) => catchUpFeed(state, feed, users, windowMs));
  const rowCount = counts.flat().reduce((sum, count) => sum + count, 0);

  if (rowCount > 0) {
    state.log.info({ realtime: { rowCount, streamCount: listStreams(state).length } }, CAUGHT_UP_MESSAGE);
  }

  return rowCount;
}

async function catchUpSafely(state, windowMs) {
  try {
    await runInContext(state.context, () => catchUp(state, windowMs));
  } catch (err) {
    state.log.warn({ err }, CATCH_UP_FAILED_MESSAGE);

    return false;
  }

  return true;
}

function scheduleCatchUp(state) {
  if (state.isClosing) {
    return false;
  }

  const { catchUpInterval, catchUpSpread } = state.config.realtime;

  state.catchUpTimer = setTimeout(() => runCatchUp(state), spread(convertStringToMs(catchUpInterval), catchUpSpread));
  state.catchUpTimer.unref();

  return true;
}

// The window reaches back to the start of the last look that went through, and by the overlap of a replay before it:
// a row a stream did not get by then commits within it. A look that failed leaves its span to the next one.
async function runCatchUp(state) {
  const startedAt = performance.now();
  const windowMs = Math.ceil(startedAt - state.lastCatchUpAt + state.overlapMs);

  state.catchingUp = catchUpSafely(state, windowMs);

  if (await state.catchingUp) {
    state.lastCatchUpAt = startedAt;
  }

  state.catchingUp = null;
  scheduleCatchUp(state);

  return true;
}

// From onReady, in the context of the app as it is then, with the services of every plugin in it.
function start(state, context) {
  if (state.isClosing || state.context !== null) {
    return false;
  }

  state.context = context;
  state.lastCatchUpAt = performance.now();
  state.heartbeatTimer = setInterval(() => beat(state), convertStringToMs(state.config.realtime.heartbeatInterval));
  state.heartbeatTimer.unref();
  scheduleCatchUp(state);

  return true;
}

function readCloseRetryMs(realtime) {
  const delayMs = convertStringToMs(realtime.reconnectDelay);

  return randomInt(delayMs, delayMs + convertStringToMs(realtime.closeReconnectWindow));
}

function listRunningPulls(state, connections) {
  return connections
    .map((connection) => readSchedule(state, connection).running?.promise)
    .filter((promise) => promise !== undefined);
}

async function forgetWhenClosed(unclosed, connection) {
  await connection.closed;
  unclosed.delete(connection);

  return true;
}

// Every stream gets a hint of its own to come back later than its usual delay: the streams of the process come back
// spread out, to another process. What left the hub before the close is waited for beside what it ends, and what has
// not closed by closeTimeout is cut.
async function closeOnce(state) {
  state.isClosing = true;
  state.ending.end();
  clearInterval(state.heartbeatTimer);
  clearTimeout(state.catchUpTimer);

  const live = [...state.all];
  const connections = [...state.settling, ...live];
  const unclosed = new Set(connections);

  live.forEach((connection) => end(state, connection, { retryMs: readCloseRetryMs(state.config.realtime) }));

  const awaited = [
    ...connections.map((connection) => forgetWhenClosed(unclosed, connection)),
    ...listRunningPulls(state, connections),
    state.catchingUp,
  ];

  try {
    await withTimeout(() => Promise.all(awaited), convertStringToMs(state.config.realtime.closeTimeout));
  } catch (error) {
    if (!isTimeoutError(error)) {
      throw error;
    }

    state.log.warn({ realtime: { connectionCount: unclosed.size } }, CLOSE_EXPIRED_MESSAGE);
    unclosed.forEach((connection) => runGuarded(connection, 'destroy'));

    return false;
  }

  return true;
}

function close(state) {
  state.closing ??= closeOnce(state);

  return state.closing;
}

// The streams of a process, whatever feeds they read, and its members, which read none: their caps, the scheduling of
// their reads, the limit of those reads on the pool, the heartbeat, the catch-up and the close. What a stream is and
// how it writes is its own.
export function createRealtimeHub({ config, log } = {}) {
  if (!isObject(config?.realtime) || !isFunction(log?.warn)) {
    throw new TypeError('createRealtimeHub({ config, log }) requires the result of createConfig() and a logger');
  }

  const state = {
    config,
    log,
    overlapMs: readReplayOverlapMs(config),
    limit: pLimit(config.realtime.dbConcurrency),
    all: new Set(),
    byUser: new Map(),
    bySession: new Map(),
    settling: new Set(),
    schedules: new WeakMap(),
    context: null,
    lastCatchUpAt: 0,
    heartbeatTimer: null,
    catchUpTimer: null,
    catchingUp: null,
    isClosing: false,
    ending: createEndGate(CLOSED),
    closing: null,
  };

  return Object.freeze({
    open: open.bind(null, state),
    join: join.bind(null, state),
    assertRoom: assertRoom.bind(null, state),
    remove: remove.bind(null, state),
    wake: wake.bind(null, state),
    endSession: endSession.bind(null, state),
    limit: state.limit,
    start: start.bind(null, state),
    close: close.bind(null, state),
    isClosing: () => state.isClosing,
    countConnections: () => state.all.size,
  });
}
