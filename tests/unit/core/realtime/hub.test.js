import { createContext, getContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { createLogger } from '#core/logger/index.js';
import { createRealtimeHub } from '#core/realtime/hub.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { rejectionOf, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { assertAppError, assertTypeError, typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

const PULL_FAILED_MESSAGE = 'A stream could not read its feed: the next wake or catch-up tries again';
const CATCH_UP_FAILED_MESSAGE = 'The catch-up of the streams failed: the next one looks back from where this one began';
const CAUGHT_UP_MESSAGE = 'The catch-up of the streams found rows they lacked: their wakes were late or lost';
const CONNECTION_FAILED_MESSAGE = 'A connection failed to write or to end';
const CLOSE_EXPIRED_MESSAGE = 'The close cut the connections that had not ended in time';

const CONNECTION_REFUSED = /^A connection of the hub requires a feed, a context, a closed promise and the methods pull, beat, lacks, end, destroy$/;
const CONNECTION_METHODS = Object.freeze(['pull', 'beat', 'lacks', 'end', 'destroy']);

const MEMBER_REFUSED = 'A member of the hub requires a context, a closed promise and the methods beat, end, destroy, and no feed: a stream opens with hub.open()';
const MEMBER_METHODS = Object.freeze(['beat', 'end', 'destroy']);

// A delay that a Retry-After gives in whole seconds, rounded up, and caps that a few connections fill.
const RECONNECT_DELAY = '2.5s';
const RETRY_AFTER = '3';
const SMALL_CAPS = Object.freeze({ maxConnections: 3, maxConnectionsPerUser: 2, reconnectDelay: RECONNECT_DELAY });

const REQUEST_ID = 'request-1';
const OTHER_REQUEST_ID = 'request-2';

// Timers that fire within a test: a beat or a look every 10 ms, the look on the dot.
const FAST_BEAT = Object.freeze({ heartbeatInterval: '0.01s' });
const FAST_LOOK = Object.freeze({ catchUpInterval: '0.01s', catchUpSpread: 0 });
const HEARTBEAT_MS = convertStringToMs(FAST_BEAT.heartbeatInterval);

// A look that never comes within a test: its timer stays pending until the close clears it.
const LATE_LOOK = Object.freeze({ catchUpInterval: '1h', catchUpSpread: 0 });
const LATE_LOOK_MS = convertStringToMs(LATE_LOOK.catchUpInterval);

const SHORT_CLOSE = Object.freeze({ closeTimeout: '0.05s' });

const CLOCK_START_MS = 1_000_000;

// The moments of three looks after start(): the first fails, the second goes through, the third follows the second.
const FIRST_LOOK_AT_MS = 1000;
const SECOND_LOOK_AT_MS = 3000;
const THIRD_LOOK_AT_MS = 4000;

// Thirty hints out of thousands of milliseconds: all of them equal would take a broken spread.
const CLOSED_STREAM_COUNT = 30;

const NEVER = new Promise(() => {});

// The close of the hub waits for a connection that has left it until its closed settles: one a test takes out, or whose
// end fails, has closed already, as a stream whose answer has ended.
const SETTLED = Promise.resolve(true);

// A hub as the plugin makes it, with a log the test reads. Its streams are opened in the context of a request by
// default, whose lines carry the id of that request; the hub is started in the context of the app.
function openHub(t, realtime = {}) {
  const sink = createLogSink();
  const config = createTestConfig({ realtime, logger: { level: 'debug', stream: sink.stream } });
  const log = createLogger(config.logger);
  const hub = createRealtimeHub({ config, log });

  t.after(() => hub.close());

  return {
    config,
    sink,
    hub,
    appContext: createContext({ config, log }),
    streamContext: createContext({ config, log: log.child({ requestId: REQUEST_ID }), requestId: REQUEST_ID }),
    feed: createFeed(t),
  };
}

function createFeed(t, findRecent = async () => []) {
  return { event: 'notification', findRecent: t.mock.fn(findRecent) };
}

// A stream as the hub sees it: what the hub calls is a spy, and an end or a cut closes it at once, as one whose
// client reads. A test that holds the close gives a promise of its own.
function createConnection(t, scope, {
  userId = uuidv7(),
  sid = uuidv7(),
  feed = scope.feed,
  context = scope.streamContext,
  closed,
  ...methods
} = {}) {
  const closing = Promise.withResolvers();
  const implementations = {
    pull: async () => 0,
    beat: () => true,
    lacks: () => false,
    end: () => closing.resolve(true),
    destroy: () => closing.resolve(true),
    ...methods,
  };

  return {
    userId,
    sid,
    feed,
    context,
    closed: closed ?? closing.promise,
    ...Object.fromEntries(Object.entries(implementations).map(([name, fn]) => [name, t.mock.fn(fn)])),
  };
}

async function openStream(t, scope, options) {
  const connection = createConnection(t, scope, options);

  await scope.hub.open(connection, async () => 0);

  return connection;
}

function openStreams(t, scope, options) {
  return Promise.all(options.map((option) => openStream(t, scope, option)));
}

function listOptions(count) {
  return Array.from({ length: count }, () => ({}));
}

function countCalls(connections, name) {
  return connections.map((connection) => connection[name].mock.callCount());
}

// Calls that each wait for the test to let them go, in the order they came.
function createGates() {
  const gates = [];

  function enter() {
    const gate = Promise.withResolvers();

    gates.push(gate);

    return gate.promise;
  }

  function release(index, value = 0) {
    gates[index].resolve(value);

    return true;
  }

  return { enter, release };
}

// The clock the window of a look goes by. Timers go by their own.
function mockClock(t) {
  const clock = { now: CLOCK_START_MS };

  t.mock.method(performance, 'now', () => clock.now);

  return clock;
}

function describeFailures(sink, message) {
  return findLogLines(sink, message).map((line) => [line.level, line.requestId ?? null, line.err?.message]);
}

async function recordWhenSettled(events, name, promise) {
  events.push([name, await promise]);

  return true;
}

// A member as the hub sees it, a socket: a connection with no feed. Its pull and lacks stay spies that a wake or a
// catch-up must never call, and its closed never rejects, as the hub requires of a member.
function createMember(t, scope, options) {
  const { feed, ...member } = createConnection(t, scope, options);

  return member;
}

function joinMember(t, scope, options) {
  const member = createMember(t, scope, options);

  scope.hub.join(member);

  return member;
}

function joinMembers(t, scope, options) {
  return options.map((option) => joinMember(t, scope, option));
}

function countMemberCalls(member) {
  return MEMBER_METHODS.map((name) => member[name].mock.callCount());
}

// The refusals of the caps as a client gets them: the cap of a user tells when to come back, that of the process not.
function isUserFull(error) {
  assertAppError(error, { code: ERROR_CODE.RATE_LIMIT_ERROR, statusCode: 429 });
  assert.deepEqual(error.headers, { [HEADER.RETRY_AFTER]: RETRY_AFTER });

  return true;
}

function isProcessFull(error) {
  assertAppError(error, { code: ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, statusCode: 503 });
  assert.equal(error.headers, undefined);

  return true;
}

describe('createRealtimeHub', () => {
  test('requires the result of createConfig() and a logger', () => {
    const config = createTestConfig();
    const log = createLogger(config.logger);
    const refusal = typeErrorOf('createRealtimeHub({ config, log }) requires the result of createConfig() and a logger');

    assert.throws(() => createRealtimeHub(), refusal);
    assert.throws(() => createRealtimeHub({ config: { ...config, realtime: undefined }, log }), refusal);
    assert.throws(() => createRealtimeHub({ config }), refusal);
    assert.throws(() => createRealtimeHub({ config, log: {} }), refusal);
  });
});

describe('realtime hub: opening a stream', () => {
  test('registers the stream before its first pull, resolves with what that pull gives, and serves the wakes of its user from then on', async (t) => {
    const scope = openHub(t);
    const connection = createConnection(t, scope);
    const counts = [];
    const opened = await scope.hub.open(connection, async () => {
      counts.push(scope.hub.countConnections());

      return 'opened';
    });

    assert.deepEqual([opened, counts, scope.hub.countConnections()], ['opened', [1], 1]);
    assert.equal(connection.pull.mock.callCount(), 0);
    assert.equal(scope.hub.wake(connection.userId), true);
    assert.equal(connection.pull.mock.callCount(), 1);
  });

  test('holds the wakes that come during the first pull until it has ended, then pulls once for all of them', async (t) => {
    const scope = openHub(t);
    const connection = createConnection(t, scope);
    const first = Promise.withResolvers();
    const opening = scope.hub.open(connection, () => first.promise);

    scope.hub.wake(connection.userId);
    scope.hub.wake(connection.userId);
    scope.hub.wake(connection.userId);
    await nextTurn();

    assert.equal(connection.pull.mock.callCount(), 0);

    first.resolve(0);
    await opening;

    assert.equal(connection.pull.mock.callCount(), 1);

    await nextTurn();

    assert.equal(connection.pull.mock.callCount(), 1);
  });

  test('leaves the hub and rethrows the very error when its first pull fails: a wake that came meanwhile pulls nothing, and its user gets the place back', async (t) => {
    const scope = openHub(t, { maxConnectionsPerUser: 1 });
    const connection = createConnection(t, scope, { closed: SETTLED });
    const failure = new Error('the anchor could not be read');
    const first = Promise.withResolvers();
    const opening = rejectionOf(scope.hub.open(connection, () => first.promise));

    scope.hub.wake(connection.userId);
    first.reject(failure);

    assert.equal(await opening, failure);
    assert.equal(scope.hub.countConnections(), 0);

    scope.hub.wake(connection.userId);
    scope.hub.endSession(connection.sid, ERROR_CODE.SESSION_REVOKED);
    await nextTurn();

    assert.deepEqual(countCalls([connection], 'pull'), [0]);
    assert.deepEqual(countCalls([connection], 'end'), [0]);

    await openStream(t, scope, { userId: connection.userId });

    assert.equal(scope.hub.countConnections(), 1);
  });

  test('refuses a connection without one of its methods, its feed, its context or a closed promise, and a first pull that is no function, and registers nothing', async (t) => {
    const scope = openHub(t);
    const valid = createConnection(t, scope);
    const firstPull = t.mock.fn(async () => 0);
    const broken = [
      ...CONNECTION_METHODS.map((name) => ({ ...valid, [name]: undefined })),
      { ...valid, feed: null },
      { ...valid, context: undefined },
      { ...valid, closed: { then: () => true } },
      null,
    ];
    const errors = await Promise.all(broken.map((connection) => rejectionOf(scope.hub.open(connection, firstPull))));

    errors.forEach((error) => assertTypeError(error, CONNECTION_REFUSED));
    await assert.rejects(scope.hub.open(valid, null), typeErrorOf('hub.open(connection, firstPull) requires a function'));
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(scope.hub.countConnections(), 0);
  });
});

describe('realtime hub: its caps', () => {
  test('refuses a stream of a user past maxConnectionsPerUser with RATE_LIMIT_ERROR and a Retry-After of the whole seconds of reconnectDelay, before its first pull: another user still gets in', async (t) => {
    const scope = openHub(t, { maxConnectionsPerUser: 2, reconnectDelay: '2.5s' });
    const userId = uuidv7();
    const firstPull = t.mock.fn(async () => 0);

    await openStreams(t, scope, [{ userId }, { userId }]);

    const error = await rejectionOf(scope.hub.open(createConnection(t, scope, { userId }), firstPull));

    assert.ok(error instanceof AppError);
    assert.deepEqual([error.code, error.statusCode, error.headers], [ERROR_CODE.RATE_LIMIT_ERROR, 429, { [HEADER.RETRY_AFTER]: '3' }]);
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(scope.hub.countConnections(), 2);

    await openStream(t, scope);

    assert.equal(scope.hub.countConnections(), 3);
  });

  test('refuses any stream past maxConnections with SERVICE_UNAVAILABLE_ERROR before its first pull, also one of a user below a cap of its own', async (t) => {
    const scope = openHub(t, { maxConnections: 2, maxConnectionsPerUser: 2 });
    const firstPull = t.mock.fn(async () => 0);
    const [first] = await openStreams(t, scope, listOptions(2));
    const errors = await Promise.all([createConnection(t, scope), createConnection(t, scope, { userId: first.userId })]
      .map((connection) => rejectionOf(scope.hub.open(connection, firstPull))));

    assert.deepEqual(errors.map((error) => [error instanceof AppError, error.code, error.statusCode]), [
      [true, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 503],
      [true, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 503],
    ]);
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(scope.hub.countConnections(), 2);
  });

  test('refuses every stream with SERVICE_UNAVAILABLE_ERROR once its close has begun', async (t) => {
    const scope = openHub(t);
    const firstPull = t.mock.fn(async () => 0);
    const closing = scope.hub.close();
    const error = await rejectionOf(scope.hub.open(createConnection(t, scope), firstPull));

    assert.equal(scope.hub.isClosing(), true);
    assert.deepEqual([error instanceof AppError, error.code, error.statusCode], [true, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 503]);
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(await closing, true);
  });
});

describe('realtime hub: wakes', () => {
  test('pulls at once every stream of the user it wakes, each in the context it was opened in whatever context the wake comes from, and no stream of another user', async (t) => {
    const scope = openHub(t);
    const userId = uuidv7();
    const seen = [];

    async function pull() {
      seen.push(getContext().requestId);

      return 0;
    }

    const streams = await openStreams(t, scope, [REQUEST_ID, OTHER_REQUEST_ID].map((requestId) => ({
      userId,
      context: createContext({ ...scope.streamContext, requestId }),
      pull,
    })));
    const stranger = await openStream(t, scope);

    assert.equal(runInContext(scope.appContext, () => scope.hub.wake(userId)), true);
    assert.deepEqual(countCalls([...streams, stranger], 'pull'), [1, 1, 0]);
    assert.deepEqual(seen, [REQUEST_ID, OTHER_REQUEST_ID]);
  });

  test('does nothing for a user with no stream in the process', async (t) => {
    const scope = openHub(t);
    const stream = await openStream(t, scope);

    assert.equal(scope.hub.wake(uuidv7()), true);

    await nextTurn();

    assert.deepEqual(countCalls([stream], 'pull'), [0]);
  });

  test('runs one pull of a stream at a time and keeps one waiting: any number of wakes during a pull gives exactly one pull after it, and a wake after that one pulls again', async (t) => {
    const scope = openHub(t);
    const gates = createGates();
    const stream = await openStream(t, scope, { pull: gates.enter });

    scope.hub.wake(stream.userId);

    assert.deepEqual(countCalls([stream], 'pull'), [1]);

    Array.from({ length: 5 }).forEach(() => scope.hub.wake(stream.userId));
    await nextTurn();

    assert.deepEqual(countCalls([stream], 'pull'), [1]);

    gates.release(0);
    await waitFor(() => stream.pull.mock.callCount() === 2, 'the pull after the first one');
    gates.release(1);
    await nextTurn();

    assert.deepEqual(countCalls([stream], 'pull'), [2]);

    scope.hub.wake(stream.userId);

    assert.deepEqual(countCalls([stream], 'pull'), [3]);

    gates.release(2);
  });

  test('never throws: a pull that throws or rejects is logged as a warning in the log of its stream, and the next wake pulls again', async (t) => {
    const scope = openHub(t);
    const failures = [
      () => {
        throw new Error('a pull that throws');
      },
      () => Promise.reject(new Error('a pull that rejects')),
    ];
    const stream = await openStream(t, scope, { pull: () => (failures.length ? failures.shift()() : 0) });

    assert.equal(scope.hub.wake(stream.userId), true);
    await nextTurn();
    assert.equal(scope.hub.wake(stream.userId), true);
    await nextTurn();
    assert.equal(scope.hub.wake(stream.userId), true);
    await nextTurn();

    assert.deepEqual(countCalls([stream], 'pull'), [3]);
    assert.deepEqual(describeFailures(scope.sink, PULL_FAILED_MESSAGE), [
      [LOG_LEVEL.WARN, REQUEST_ID, 'a pull that throws'],
      [LOG_LEVEL.WARN, REQUEST_ID, 'a pull that rejects'],
    ]);
  });
});

describe('realtime hub: removing and ending streams', () => {
  test('remove() takes a stream out of the hub at once and once: neither a wake nor the end of its session reaches it, and its user gets the place back', async (t) => {
    const scope = openHub(t, { maxConnectionsPerUser: 1 });
    const removed = await openStream(t, scope, { closed: SETTLED });

    assert.deepEqual([scope.hub.remove(removed), scope.hub.remove(removed), scope.hub.countConnections()], [true, false, 0]);

    const next = await openStream(t, scope, { userId: removed.userId });

    scope.hub.wake(removed.userId);
    scope.hub.endSession(removed.sid, ERROR_CODE.SESSION_REVOKED);

    assert.deepEqual(countCalls([removed, next], 'pull'), [0, 1]);
    assert.deepEqual(countCalls([removed, next], 'end'), [0, 0]);
  });

  test('endSession() ends every stream of that session with the code it is given, and no other, and takes them out of the hub', async (t) => {
    const scope = openHub(t);
    const userId = uuidv7();
    const sid = uuidv7();
    const revoked = await openStreams(t, scope, [{ userId, sid }, { userId, sid }]);
    const [kept, stranger] = await openStreams(t, scope, [{ userId }, {}]);

    assert.equal(scope.hub.endSession(sid, ERROR_CODE.SESSION_REVOKED), true);
    assert.deepEqual(
      [...revoked, kept, stranger].map((stream) => stream.end.mock.calls.map((call) => call.arguments)),
      [[[{ code: ERROR_CODE.SESSION_REVOKED }]], [[{ code: ERROR_CODE.SESSION_REVOKED }]], [], []],
    );
    assert.equal(scope.hub.countConnections(), 2);

    scope.hub.wake(userId);
    scope.hub.endSession(sid, ERROR_CODE.SESSION_REVOKED);

    assert.deepEqual(countCalls([...revoked, kept], 'pull'), [0, 0, 1]);
    assert.deepEqual(countCalls(revoked, 'end'), [1, 1]);
  });

  test('endSession() never throws: an end that fails is logged in the log of its stream, the other streams of the session still end, and all of them leave the hub', async (t) => {
    const scope = openHub(t);
    const sid = uuidv7();
    const [failing, other] = await openStreams(t, scope, [
      {
        sid,
        closed: SETTLED,
        end: () => {
          throw new Error('the socket is gone');
        },
      },
      { sid },
    ]);

    assert.equal(scope.hub.endSession(sid, ERROR_CODE.SESSION_REVOKED), true);
    assert.deepEqual(countCalls([failing, other], 'end'), [1, 1]);
    assert.equal(scope.hub.countConnections(), 0);
    assert.deepEqual(describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE), [[LOG_LEVEL.ERROR, REQUEST_ID, 'the socket is gone']]);
    assert.equal(scope.hub.endSession(uuidv7(), ERROR_CODE.SESSION_REVOKED), true);
  });
});

describe('realtime hub: its limiter', () => {
  test('limit() runs at most dbConcurrency reads at once, and the next one as soon as one of them ends', async (t) => {
    const scope = openHub(t, { dbConcurrency: 2 });
    const gates = createGates();
    const started = [];
    const reads = ['first', 'second', 'third'].map((name) => scope.hub.limit(() => {
      started.push(name);

      return gates.enter();
    }));

    assert.deepEqual([scope.hub.limit.activeCount, scope.hub.limit.pendingCount], [2, 1]);

    await nextTurn();

    assert.deepEqual(started, ['first', 'second']);

    gates.release(0, 'first');
    await waitFor(() => started.length === 3, 'the third read to start');
    gates.release(1, 'second');
    gates.release(2, 'third');

    assert.deepEqual(await Promise.all(reads), ['first', 'second', 'third']);
    assert.deepEqual([scope.hub.limit.activeCount, scope.hub.limit.pendingCount], [0, 0]);
  });
});

describe('realtime hub: the heartbeat', () => {
  test('start() beats every stream every heartbeatInterval, and a beat that fails is logged in the log of its stream without stopping the others', async (t) => {
    const scope = openHub(t, FAST_BEAT);
    const streams = await openStreams(t, scope, [
      {
        beat: () => {
          throw new Error('the stream is gone');
        },
      },
      {},
    ]);

    assert.equal(scope.hub.start(scope.appContext), true);

    await waitFor(() => countCalls(streams, 'beat').every((count) => count >= 3), 'three beats of each stream');

    const failures = describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE);

    assert.ok(failures.length >= 3, `${failures.length} failed beat(s) logged`);
    assert.deepEqual(new Set(failures.map((failure) => failure.join())), new Set([[LOG_LEVEL.ERROR, REQUEST_ID, 'the stream is gone'].join()]));
  });

  test('beats nothing before start(), and starts once: a second start() and one after the close are refused', async (t) => {
    const idle = openHub(t, FAST_BEAT);
    const control = openHub(t, FAST_BEAT);
    const [waiting, beating] = await Promise.all([openStream(t, idle), openStream(t, control)]);

    assert.deepEqual([control.hub.start(control.appContext), control.hub.start(control.appContext)], [true, false]);

    await waitFor(() => beating.beat.mock.callCount() >= 3, 'three beats of the started hub');

    assert.deepEqual(countCalls([waiting], 'beat'), [0]);
    assert.equal(await idle.hub.close(), true);
    assert.equal(idle.hub.start(idle.appContext), false);
  });
});

describe('realtime hub: the catch-up', () => {
  test('asks the feed of the streams about their users in batches of catchUpBatchSize, each user once and each feed about its own, with the window of the look, through the limiter of the hub and in the context it was started in', async (t) => {
    mockClock(t);

    const scope = openHub(t, { ...FAST_LOOK, catchUpBatchSize: 2, dbConcurrency: 1 });
    const contexts = [];

    async function findRecent() {
      contexts.push(getContext());

      return [];
    }

    const [feed, otherFeed] = [createFeed(t, findRecent), createFeed(t, findRecent)];
    const users = Array.from({ length: 6 }, () => uuidv7());

    await openStreams(t, scope, [
      ...users.slice(0, 5).map((userId) => ({ userId, feed })),
      { userId: users[0], feed },
      { userId: users[1], feed: otherFeed },
      { userId: users[5], feed: otherFeed },
    ]);

    const held = Promise.withResolvers();
    const holding = scope.hub.limit(() => held.promise);

    scope.hub.start(scope.appContext);
    await waitFor(() => scope.hub.limit.pendingCount === 1, 'the read of the look to wait for the limiter');

    assert.equal(feed.findRecent.mock.callCount(), 0);

    held.resolve(true);
    await holding;
    await waitFor(() => otherFeed.findRecent.mock.callCount() >= 1, 'a whole look');

    const windowMs = readReplayOverlapMs(scope.config);

    assert.deepEqual(feed.findRecent.mock.calls.slice(0, 3).map((call) => call.arguments), [
      [{ userIds: users.slice(0, 2), windowMs }],
      [{ userIds: users.slice(2, 4), windowMs }],
      [{ userIds: users.slice(4, 5), windowMs }],
    ]);
    assert.deepEqual(otherFeed.findRecent.mock.calls[0].arguments, [{ userIds: [users[1], users[5]], windowMs }]);
    assert.ok(contexts.every((context) => context === scope.appContext), 'a read of a look ran outside the context the hub was started in');
  });

  test('pulls once each stream that lacks a row of a look and no other, in the context of that stream, and tells in one info line how many rows the streams lacked and how many streams the process holds', async (t) => {
    const scope = openHub(t, FAST_LOOK);
    const [userA, userB, userC, userD, stranger] = Array.from({ length: 5 }, () => uuidv7());
    const rows = [userA, userA, userB, userC, stranger].map((userId) => ({ userId, id: uuidv7() }));
    const looks = [rows];
    const feed = createFeed(t, async () => looks.shift() ?? []);
    const pulledIn = [];

    async function pull() {
      pulledIn.push(getContext());

      return 0;
    }

    const streams = await openStreams(t, scope, [
      {
        userId: userA,
        feed,
        lacks: (row) => row.userId === userA,
        pull,
      },
      { userId: userA, feed },
      { userId: userB, feed, lacks: () => true },
      { userId: userC, feed },
      { userId: userD, feed },
    ]);

    scope.hub.start(scope.appContext);
    await waitFor(() => feed.findRecent.mock.callCount() >= 3, 'two looks after the one that found the rows');

    assert.deepEqual(countCalls(streams, 'pull'), [1, 0, 1, 0, 0]);
    assert.deepEqual(streams.map((stream) => stream.lacks.mock.calls.map((call) => call.arguments[0])), [
      rows.slice(0, 2),
      rows.slice(0, 2),
      [rows[2]],
      [rows[3]],
      [],
    ]);
    assert.equal(pulledIn.length, 1);
    assert.equal(pulledIn[0], scope.streamContext);
    assert.deepEqual(findLogLines(scope.sink, CAUGHT_UP_MESSAGE).map((line) => [line.level, line.realtime]), [
      [LOG_LEVEL.INFO, { rowCount: 3, streamCount: 5 }],
    ]);
  });

  test('writes no line and pulls nothing when every stream has the rows of its look', async (t) => {
    const scope = openHub(t, FAST_LOOK);
    const users = [uuidv7(), uuidv7()];
    const looks = [users.map((userId) => ({ userId, id: uuidv7() }))];
    const feed = createFeed(t, async () => looks.shift() ?? []);
    const streams = await openStreams(t, scope, users.map((userId) => ({ userId, feed })));

    scope.hub.start(scope.appContext);
    await waitFor(() => feed.findRecent.mock.callCount() >= 3, 'two looks after the one that found the rows');

    assert.deepEqual(countCalls(streams, 'lacks'), [1, 1]);
    assert.deepEqual(countCalls(streams, 'pull'), [0, 0]);
    assert.deepEqual(findLogLines(scope.sink, CAUGHT_UP_MESSAGE), []);
  });

  test('logs a look that fails as a warning, and the next look reaches back to where the failed one began, by the overlap of a replay further', async (t) => {
    const clock = mockClock(t);
    const scope = openHub(t, FAST_LOOK);
    const steps = [
      () => {
        clock.now = CLOCK_START_MS + SECOND_LOOK_AT_MS;

        throw new Error('the database is away');
      },
      () => {
        clock.now = CLOCK_START_MS + THIRD_LOOK_AT_MS;

        return [];
      },
    ];
    const feed = createFeed(t, async () => (steps.length ? steps.shift()() : []));

    await openStream(t, scope, { feed });
    scope.hub.start(scope.appContext);
    clock.now = CLOCK_START_MS + FIRST_LOOK_AT_MS;
    await waitFor(() => feed.findRecent.mock.callCount() >= 3, 'three looks');

    const overlapMs = readReplayOverlapMs(scope.config);

    assert.deepEqual(feed.findRecent.mock.calls.slice(0, 3).map((call) => call.arguments[0].windowMs), [
      FIRST_LOOK_AT_MS + overlapMs,
      SECOND_LOOK_AT_MS + overlapMs,
      THIRD_LOOK_AT_MS - SECOND_LOOK_AT_MS + overlapMs,
    ]);
    assert.deepEqual(describeFailures(scope.sink, CATCH_UP_FAILED_MESSAGE), [[LOG_LEVEL.WARN, null, 'the database is away']]);
  });
});

describe('realtime hub: the close', () => {
  test('ends every stream with a retry hint of its own from reconnectDelay to reconnectDelay + closeReconnectWindow, takes them out of the hub, and resolves true once all have closed', async (t) => {
    const scope = openHub(t, { reconnectDelay: '1s', closeReconnectWindow: '2s' });
    const streams = await openStreams(t, scope, listOptions(CLOSED_STREAM_COUNT));
    const delayMs = convertStringToMs(scope.config.realtime.reconnectDelay);
    const windowMs = convertStringToMs(scope.config.realtime.closeReconnectWindow);

    assert.equal(await scope.hub.close(), true);

    const calls = streams.map((stream) => stream.end.mock.calls.map((call) => call.arguments));
    const hints = calls.map(([[options]]) => options.retryMs);

    assert.deepEqual(calls.map((call) => call.map(([options]) => Object.keys(options))), streams.map(() => [['retryMs']]));
    assert.deepEqual(hints.filter((retryMs) => !Number.isInteger(retryMs) || retryMs < delayMs || retryMs > delayMs + windowMs), []);
    assert.ok(new Set(hints).size > 1, `every stream got the same hint: ${hints[0]}`);
    assert.deepEqual([scope.hub.countConnections(), scope.hub.isClosing()], [0, true]);
    assert.deepEqual(countCalls(streams, 'destroy'), streams.map(() => 0));
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE), []);
  });

  test('waits for every stream it has ended to close before it resolves', async (t) => {
    const scope = openHub(t);
    const closings = [Promise.withResolvers(), Promise.withResolvers()];
    const streams = await openStreams(t, scope, closings.map((closing) => ({ closed: closing.promise, end: () => true })));
    const events = [];
    const recording = recordWhenSettled(events, 'the close', scope.hub.close());

    assert.deepEqual(countCalls(streams, 'end'), [1, 1]);

    closings[0].resolve(true);
    await nextTurn();
    events.push(['the last stream closes']);
    closings[1].resolve(true);
    await recording;

    assert.deepEqual(events, [['the last stream closes'], ['the close', true]]);
  });

  test('cuts at closeTimeout only the streams that have not closed by then, names how many in one warning, and resolves false', async (t) => {
    const scope = openHub(t, SHORT_CLOSE);
    const closing = await openStreams(t, scope, listOptions(3));
    const stuck = await openStream(t, scope, { end: () => true });

    assert.equal(await scope.hub.close(), false);
    assert.deepEqual(countCalls([...closing, stuck], 'end'), [1, 1, 1, 1]);
    assert.deepEqual(countCalls([...closing, stuck], 'destroy'), [0, 0, 0, 1]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE).map((line) => [line.level, line.realtime]), [
      [LOG_LEVEL.WARN, { connectionCount: 1 }],
    ]);
  });

  test('waits for a connection that left the hub before it and has not closed yet, as a socket whose running message and onClose follow its close: it ends that one no more, and resolves true once it has closed', async (t) => {
    const scope = openHub(t);
    const closing = Promise.withResolvers();
    const member = joinMember(t, scope, { closed: closing.promise });
    const stream = await openStream(t, scope);
    const events = [];

    assert.equal(scope.hub.remove(member), true);

    const recording = recordWhenSettled(events, 'the close', scope.hub.close());

    await nextTurn();
    events.push(['the member closes']);
    closing.resolve(true);
    await recording;

    assert.deepEqual(events, [['the member closes'], ['the close', true]]);
    assert.deepEqual([countMemberCalls(member), countCalls([stream], 'end')], [[0, 0, 0], [1]]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE), []);
  });

  test('cuts at closeTimeout a connection that left the hub before it and has not closed by then, beside one it has ended itself, and counts both in its warning', async (t) => {
    const scope = openHub(t, SHORT_CLOSE);
    const member = joinMember(t, scope, { closed: NEVER });
    const stuck = await openStream(t, scope, { end: () => true });

    scope.hub.remove(member);

    assert.equal(await scope.hub.close(), false);
    assert.deepEqual([countMemberCalls(member), countCalls([stuck], 'destroy')], [[0, 0, 1], [1]]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE).map((line) => [line.level, line.realtime]), [
      [LOG_LEVEL.WARN, { connectionCount: 2 }],
    ]);
  });

  test('a second remove() of a connection gives false and changes nothing: the close waits for it once and cuts it once, and one that has closed since it left holds no close', async (t) => {
    const scope = openHub(t, SHORT_CLOSE);
    const [pending, gone] = joinMembers(t, scope, [{ closed: NEVER }, { closed: SETTLED }]);

    assert.deepEqual([pending, gone].flatMap((member) => [scope.hub.remove(member), scope.hub.remove(member)]), [true, false, true, false]);

    await nextTurn();

    assert.equal(await scope.hub.close(), false);
    assert.deepEqual([pending, gone].map((member) => countMemberCalls(member)), [[0, 0, 1], [0, 0, 0]]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE).map((line) => [line.level, line.realtime]), [
      [LOG_LEVEL.WARN, { connectionCount: 1 }],
    ]);
  });

  test('a connection whose closed rejects once it has left the hub breaks its contract: the failure is logged in its log, nothing is left unhandled, and the close waits for it no more', async (t) => {
    const scope = openHub(t);
    const closing = Promise.withResolvers();
    const member = joinMember(t, scope, { closed: closing.promise });

    scope.hub.remove(member);
    closing.reject(new Error('the close broke'));
    await nextTurn();

    assert.deepEqual(describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE), [[LOG_LEVEL.ERROR, REQUEST_ID, 'the close broke']]);
    assert.equal(await scope.hub.close(), true);
    assert.deepEqual(countMemberCalls(member), [0, 0, 0]);
  });

  test('is one close however often it is called: the same promise, and each stream ended once', async (t) => {
    const scope = openHub(t);
    const streams = await openStreams(t, scope, listOptions(2));
    const first = scope.hub.close();
    const second = scope.hub.close();

    assert.equal(first, second);
    assert.equal(await first, true);
    assert.equal(await scope.hub.close(), true);
    assert.deepEqual(countCalls(streams, 'end'), [1, 1]);
  });

  test('clears the timers of the heartbeat and of the catch-up, and no stream beats after it', async (t) => {
    const intervals = t.mock.method(globalThis, 'setInterval');
    const timeouts = t.mock.method(globalThis, 'setTimeout');
    const clearedIntervals = t.mock.method(globalThis, 'clearInterval');
    const clearedTimeouts = t.mock.method(globalThis, 'clearTimeout');
    const scope = openHub(t, { ...FAST_BEAT, ...LATE_LOOK });
    const stream = await openStream(t, scope);

    scope.hub.start(scope.appContext);

    const heartbeat = intervals.mock.calls.find((call) => call.arguments[1] === HEARTBEAT_MS)?.result;
    const look = timeouts.mock.calls.find((call) => call.arguments[1] === LATE_LOOK_MS)?.result;

    assert.ok(heartbeat && look, 'start() set no timer of the heartbeat or of the catch-up');

    await waitFor(() => stream.beat.mock.callCount() >= 2, 'two beats');
    await scope.hub.close();

    assert.ok(clearedIntervals.mock.calls.some((call) => call.arguments[0] === heartbeat), 'the heartbeat was not cleared');
    assert.ok(clearedTimeouts.mock.calls.some((call) => call.arguments[0] === look), 'the next look was not cleared');

    const beats = stream.beat.mock.callCount();
    const control = openHub(t, FAST_BEAT);
    const beating = await openStream(t, control);

    control.hub.start(control.appContext);
    await waitFor(() => beating.beat.mock.callCount() >= 3, 'three beats of another hub');

    assert.equal(stream.beat.mock.callCount(), beats);
  });

  test('does not wait for a look whose read hangs: the read is left behind, it pulls no stream, and the close resolves true', async (t) => {
    const scope = openHub(t, FAST_LOOK);
    const feed = createFeed(t, () => NEVER);
    const stream = await openStream(t, scope, { feed, lacks: () => true });

    scope.hub.start(scope.appContext);
    await waitFor(() => feed.findRecent.mock.callCount() === 1, 'the read of a look');

    assert.equal(await scope.hub.close(), true);
    assert.deepEqual(countCalls([stream], 'pull'), [0]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE), []);
  });
});

describe('realtime hub: joining a member', () => {
  test('registers a member before join() returns and counts it among the connections, calls none of its methods, and remove() takes it out once', (t) => {
    const scope = openHub(t);
    const member = createMember(t, scope, { closed: SETTLED });

    assert.equal(scope.hub.join(member), true);
    assert.equal(scope.hub.countConnections(), 1);
    assert.deepEqual(countMemberCalls(member), [0, 0, 0]);
    assert.deepEqual([scope.hub.remove(member), scope.hub.remove(member), scope.hub.countConnections()], [true, false, 0]);
  });

  test('refuses a member without one of its methods, its context or a closed promise, one with a feed, a null one too, and anything but a plain object, and registers nothing', (t) => {
    const scope = openHub(t);
    const valid = createMember(t, scope);
    const broken = [
      ...MEMBER_METHODS.map((name) => ({ ...valid, [name]: undefined })),
      { ...valid, feed: scope.feed },
      { ...valid, feed: null },
      { ...valid, context: undefined },
      { ...valid, closed: { then: () => true } },
      null,
      [valid],
    ];

    broken.forEach((member) => assert.throws(() => scope.hub.join(member), typeErrorOf(MEMBER_REFUSED)));
    assert.equal(scope.hub.countConnections(), 0);
  });

  test('refuses every member with SERVICE_UNAVAILABLE_ERROR once the close has begun, and calls none of its methods', async (t) => {
    const scope = openHub(t);
    const closing = scope.hub.close();
    const member = createMember(t, scope);

    assert.throws(() => scope.hub.join(member), isProcessFull);
    assert.deepEqual(countMemberCalls(member), [0, 0, 0]);
    assert.equal(scope.hub.countConnections(), 0);
    assert.equal(await closing, true);
  });
});

describe('realtime hub: the caps of members and streams', () => {
  test('refuses a member of a user whose streams fill maxConnectionsPerUser, and a stream of one whose members fill it, with RATE_LIMIT_ERROR and a Retry-After of the whole seconds of reconnectDelay, and registers neither', async (t) => {
    const scope = openHub(t, { reconnectDelay: RECONNECT_DELAY });
    const { maxConnectionsPerUser } = scope.config.realtime;
    const [streamUserId, memberUserId] = [uuidv7(), uuidv7()];
    const firstPull = t.mock.fn(async () => 0);

    await openStreams(t, scope, listOptions(maxConnectionsPerUser).map(() => ({ userId: streamUserId })));
    joinMembers(t, scope, listOptions(maxConnectionsPerUser).map(() => ({ userId: memberUserId })));

    assert.throws(() => scope.hub.join(createMember(t, scope, { userId: streamUserId })), isUserFull);
    await assert.rejects(scope.hub.open(createConnection(t, scope, { userId: memberUserId }), firstPull), isUserFull);
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(scope.hub.countConnections(), 2 * maxConnectionsPerUser);
  });

  test('refuses a member and a stream with SERVICE_UNAVAILABLE_ERROR once streams and members together fill maxConnections, also those of a user below a cap of its own', async (t) => {
    const scope = openHub(t, SMALL_CAPS);
    const firstPull = t.mock.fn(async () => 0);

    await openStream(t, scope);
    joinMembers(t, scope, listOptions(SMALL_CAPS.maxConnections - 1));

    assert.throws(() => scope.hub.join(createMember(t, scope)), isProcessFull);
    await assert.rejects(scope.hub.open(createConnection(t, scope), firstPull), isProcessFull);
    assert.equal(firstPull.mock.callCount(), 0);
    assert.equal(scope.hub.countConnections(), SMALL_CAPS.maxConnections);
  });
});

describe('realtime hub: assertRoom()', () => {
  test('gives true while a user and the process have room and registers nothing, and throws RATE_LIMIT_ERROR with a Retry-After of the whole seconds of reconnectDelay once the streams and members of a user fill its cap, while another user still has room', async (t) => {
    const scope = openHub(t, SMALL_CAPS);
    const userId = uuidv7();

    assert.equal(scope.hub.assertRoom(userId), true);

    await openStream(t, scope, { userId });

    assert.equal(scope.hub.assertRoom(userId), true);

    joinMember(t, scope, { userId });

    assert.throws(() => scope.hub.assertRoom(userId), isUserFull);
    assert.equal(scope.hub.assertRoom(uuidv7()), true);
    assert.equal(scope.hub.countConnections(), 2);
  });

  test('throws SERVICE_UNAVAILABLE_ERROR for any user once the process is full, also for one below a cap of its own, and once the close has begun', async (t) => {
    const scope = openHub(t, SMALL_CAPS);
    const idle = openHub(t);
    const [member] = joinMembers(t, scope, listOptions(SMALL_CAPS.maxConnections));

    assert.throws(() => scope.hub.assertRoom(uuidv7()), isProcessFull);
    assert.throws(() => scope.hub.assertRoom(member.userId), isProcessFull);

    const closing = idle.hub.close();

    assert.throws(() => idle.hub.assertRoom(uuidv7()), isProcessFull);
    assert.equal(await closing, true);
  });
});

describe('realtime hub: members', () => {
  test('a wake passes members by: it pulls the streams of its user and no member, also for a user with members alone', async (t) => {
    const scope = openHub(t);
    const userId = uuidv7();
    const stream = await openStream(t, scope, { userId });
    const member = joinMember(t, scope, { userId });
    const loner = joinMember(t, scope);

    assert.equal(scope.hub.wake(userId), true);
    assert.equal(scope.hub.wake(loner.userId), true);
    await nextTurn();

    assert.deepEqual(countCalls([stream, member, loner], 'pull'), [1, 0, 0]);
  });

  test('a catch-up passes members by: it asks each feed about the users of its streams alone, asks no member what it lacks and pulls none, and counts no member among the streams of its line', async (t) => {
    const scope = openHub(t, FAST_LOOK);
    const [userId, lonerId] = [uuidv7(), uuidv7()];
    const looks = [[userId, lonerId].map((rowUserId) => ({ userId: rowUserId, id: uuidv7() }))];
    const feed = createFeed(t, async () => looks.shift() ?? []);
    const stream = await openStream(t, scope, { userId, feed, lacks: () => true });
    const members = joinMembers(t, scope, [userId, lonerId].map((memberUserId) => ({ userId: memberUserId, lacks: () => true })));

    scope.hub.start(scope.appContext);
    await waitFor(() => feed.findRecent.mock.callCount() >= 3, 'two looks after the one that found the rows');

    assert.deepEqual(new Set(feed.findRecent.mock.calls.flatMap((call) => call.arguments[0].userIds)), new Set([userId]));
    assert.deepEqual(countCalls([stream, ...members], 'lacks'), [1, 0, 0]);
    assert.deepEqual(countCalls([stream, ...members], 'pull'), [1, 0, 0]);
    assert.deepEqual(findLogLines(scope.sink, CATCH_UP_FAILED_MESSAGE), []);
    assert.deepEqual(findLogLines(scope.sink, CAUGHT_UP_MESSAGE).map((line) => line.realtime), [{ rowCount: 1, streamCount: 1 }]);
  });

  test('endSession() ends the members of its session with its code beside its streams and takes them out of the hub: an end that throws is logged in the log of its member, and the others still end', async (t) => {
    const scope = openHub(t);
    const sid = uuidv7();
    const stream = await openStream(t, scope, { sid });
    const members = joinMembers(t, scope, [
      {
        sid,
        closed: SETTLED,
        end: () => {
          throw new Error('the socket is gone');
        },
      },
      { sid },
      {},
    ]);
    const revoked = [[{ code: ERROR_CODE.SESSION_REVOKED }]];

    assert.equal(scope.hub.endSession(sid, ERROR_CODE.SESSION_REVOKED), true);
    assert.deepEqual([stream, ...members].map((connection) => connection.end.mock.calls.map((call) => call.arguments)), [revoked, revoked, revoked, []]);
    assert.equal(scope.hub.countConnections(), 1);
    assert.deepEqual(describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE), [[LOG_LEVEL.ERROR, REQUEST_ID, 'the socket is gone']]);
  });

  test('the heartbeat beats every member beside the streams: a beat that throws is logged in the log of its member, and the others still beat', async (t) => {
    const scope = openHub(t, FAST_BEAT);
    const stream = await openStream(t, scope);
    const members = joinMembers(t, scope, [
      {
        beat: () => {
          throw new Error('the socket is gone');
        },
      },
      {},
    ]);

    scope.hub.start(scope.appContext);
    await waitFor(() => countCalls([stream, ...members], 'beat').every((count) => count >= 3), 'three beats of each stream and member');

    const failures = describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE);

    assert.ok(failures.length >= 3, `${failures.length} failed beat(s) logged`);
    assert.deepEqual(new Set(failures.map((failure) => failure.join())), new Set([[LOG_LEVEL.ERROR, REQUEST_ID, 'the socket is gone'].join()]));
  });

  test('the close ends every member with a retry hint of its own beside the streams before close() returns, and waits for its closed, not for what its end gives back', async (t) => {
    const scope = openHub(t, { reconnectDelay: '1s', closeReconnectWindow: '2s' });
    const delayMs = convertStringToMs(scope.config.realtime.reconnectDelay);
    const windowMs = convertStringToMs(scope.config.realtime.closeReconnectWindow);
    const closing = Promise.withResolvers();
    const stream = await openStream(t, scope);
    const member = joinMember(t, scope, { closed: closing.promise, end: () => NEVER });
    const events = [];
    const recording = recordWhenSettled(events, 'the close', scope.hub.close());
    const calls = [stream, member].map((connection) => connection.end.mock.calls.map((call) => call.arguments));
    const hints = calls.flat().map(([options]) => options.retryMs);

    assert.deepEqual(calls.map((call) => call.map(([options]) => Object.keys(options))), [[['retryMs']], [['retryMs']]]);
    assert.deepEqual(hints.filter((retryMs) => !Number.isInteger(retryMs) || retryMs < delayMs || retryMs > delayMs + windowMs), []);

    await nextTurn();
    events.push(['the member closes']);
    closing.resolve(true);
    await recording;

    assert.deepEqual(events, [['the member closes'], ['the close', true]]);
    assert.deepEqual(countCalls([stream, member], 'destroy'), [0, 0]);
    assert.equal(scope.hub.countConnections(), 0);
  });

  test('the close cuts at closeTimeout the members whose closed never settles and counts them in its warning: a cut that throws is logged in the log of its member, and the others are still cut', async (t) => {
    const scope = openHub(t, SHORT_CLOSE);
    const stream = await openStream(t, scope);
    const stuck = joinMembers(t, scope, [
      {
        closed: NEVER,
        end: () => true,
        destroy: () => {
          throw new Error('the socket is gone');
        },
      },
      { closed: NEVER, end: () => true },
    ]);

    assert.equal(await scope.hub.close(), false);
    assert.deepEqual(countCalls([stream, ...stuck], 'end'), [1, 1, 1]);
    assert.deepEqual(countCalls([stream, ...stuck], 'destroy'), [0, 1, 1]);
    assert.deepEqual(findLogLines(scope.sink, CLOSE_EXPIRED_MESSAGE).map((line) => [line.level, line.realtime]), [[LOG_LEVEL.WARN, { connectionCount: 2 }]]);
    assert.deepEqual(describeFailures(scope.sink, CONNECTION_FAILED_MESSAGE), [[LOG_LEVEL.ERROR, REQUEST_ID, 'the socket is gone']]);
  });
});
