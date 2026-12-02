import { markSessionsRevoked } from '#core/auth/registry.js';
import { findContext, getContext } from '#core/context/index.js';
import { REALTIME_WAKE_CHANNEL } from '#core/realtime/bus.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { createFakeRedis, toRespArray, toRespBulk } from '#root/tests/helper/redis.js';
import { buildDownApp, connectAppRedis, runInApp } from '#root/tests/helper/session.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';
const PROBE_URL = '/realtime';

const SUBSCRIBE = 'subscribe';
const UNSUBSCRIBE = 'unsubscribe';
const MESSAGE = 'message';
const REVOKE_CHANNEL = 'auth:revoke';

const UNREADABLE_MESSAGE = 'A wake of the streams cannot be read';
const HANDLER_FAILED_MESSAGE = 'A Redis message handler failed';
const CLOSE_EXPIRED_MESSAGE = 'The close cut the connections that had not ended in time';

// What another process, or an older version of this one, might put on the channel instead of the id of a user.
const UNREADABLE_WAKES = Object.freeze(['not-a-user-id', JSON.stringify({ userId: uuidv7() })]);

const TICK = '0.05s';
const APP_CLOSE_TIMEOUT = createTestConfig().app.closeTimeout;

// Enough streams that one hint for all of them would not pass for chance.
const STREAM_COUNT = 4;

const SHORT_STREAM_CLOSE_TIMEOUT = '0.2s';
const SHORT_STREAM_CLOSE_MS = convertStringToMs(SHORT_STREAM_CLOSE_TIMEOUT);

// A timer may fire a little before its time by the clock of performance.now(); a close it ends comes this late at most.
const EARLY_MS = 20;
const LATE_MS = 1500;

function toSubscribed(channel, count) {
  return `*3${CRLF}${toRespBulk(SUBSCRIBE)}${toRespBulk(channel)}:${count}${CRLF}`;
}

// The fake of the tests answers commands and pushes nothing of its own: this one confirms every subscription, and passes
// right after it, once, what a test has put on a channel.
function createBusResponder(messages) {
  function takeMessages(channel) {
    const texts = messages.get(channel) ?? [];

    messages.delete(channel);

    return texts.map((text) => toRespArray([MESSAGE, channel, text]));
  }

  return function respond([name, ...channels]) {
    if (name.toLowerCase() !== SUBSCRIBE) {
      return null;
    }

    const confirmations = channels.map((channel, index) => toSubscribed(channel, index + 1));

    return [...confirmations, ...channels.flatMap((channel) => takeMessages(channel))].join('');
  };
}

// The app on a Redis of the bus above, its database down. Its Redis stays down until connectAppRedis(), as in the tests
// of every app: the entrypoint connects.
async function buildBusApp(t, sections = {}) {
  const sink = createLogSink();
  const messages = new Map();
  const fake = await createFakeRedis(t, createBusResponder(messages));
  const fastify = await buildDownApp(t, {
    ...sections,
    env: { APP_REDIS_HOST: LOOPBACK, APP_REDIS_PORT: String(fake.port) },
    logger: { level: 'warn', stream: sink.stream },
  });

  return {
    fastify,
    fake,
    messages,
    sink,
  };
}

function findCommand(fake, name, channel) {
  return fake.commands.find(([command, ...channels]) => command.toLowerCase() === name && channels.includes(channel));
}

// The catch-up reads a feed of every stream: this one finds nothing, and records who looked and in what context.
function createLookingFeed(calls) {
  return {
    findRecent({ userIds }) {
      calls.looks.push({ userIds, context: findContext() });

      return [];
    },
  };
}

// Where the close of the app stands when the hub ends a stream.
function recordEnd(fastify, calls, options) {
  calls.ends.push(options);
  calls.endStates.push({
    isListening: fastify.server.listening,
    isRedisReady: fastify.redis.isReady(),
    isClosing: fastify.realtime.isClosing(),
  });

  return true;
}

// What the hub knows of a stream, recording what the hub asks of it. One that does not close on end() holds the close
// of the hub until the hub destroys it.
function createStream(fastify, { userId = uuidv7(), sid = uuidv7(), isClosedOnEnd = true } = {}) {
  const closed = Promise.withResolvers();
  const calls = {
    pulls: 0,
    beats: 0,
    looks: [],
    ends: [],
    endStates: [],
    destroys: 0,
  };
  const connection = {
    userId,
    sid,
    feed: createLookingFeed(calls),
    context: fastify.context,
    closed: closed.promise,
    pull() {
      calls.pulls += 1;

      return 0;
    },
    beat() {
      calls.beats += 1;

      return true;
    },
    lacks() {
      return false;
    },
    end(options) {
      recordEnd(fastify, calls, options);

      if (isClosedOnEnd) {
        closed.resolve(true);
      }

      return true;
    },
    destroy() {
      calls.destroys += 1;
      closed.resolve(true);

      return true;
    },
  };

  return { connection, calls };
}

async function openStreams(fastify, streams) {
  await Promise.all(streams.map(({ connection }) => fastify.realtime.open(connection, () => 0)));

  return streams;
}

function readCloseRetryRange({ reconnectDelay, closeReconnectWindow }) {
  const delayMs = convertStringToMs(reconnectDelay);

  return [delayMs, delayMs + convertStringToMs(closeReconnectWindow)];
}

describe('realtime plugin', () => {
  test('is registered under the name "realtime", decorates the app with the hub of its streams, and puts the hub into the context of the app beside the services before it and into that of each request', async (t) => {
    const fastify = await buildDownApp(t);

    fastify.get(PROBE_URL, () => ({ hasHub: getContext().realtime === fastify.realtime }));

    const response = await fastify.inject(PROBE_URL);

    assert.equal(fastify.hasPlugin('realtime'), true);
    assert.equal(fastify.context.realtime, fastify.realtime);
    assert.deepEqual([fastify.context.redis, fastify.context.db], [fastify.redis, fastify.db]);
    assert.ok(Object.isFrozen(fastify.context));
    assert.ok(Object.isFrozen(fastify.realtime));
    assert.deepEqual(response.json(), { hasHub: true });
    assert.deepEqual([fastify.realtime.countConnections(), fastify.realtime.isClosing()], [0, false]);
  });

  test('opens no connection while the app is built and while it serves requests: the entrypoint connects', async (t) => {
    const { fastify, fake } = await buildBusApp(t);

    fastify.get(PROBE_URL, () => ({ isServed: true }));

    const response = await fastify.inject(PROBE_URL);

    assert.deepEqual(response.json(), { isServed: true });
    assert.deepEqual([fastify.redis.isStarted(), fastify.redis.client.status, fake.commands], [false, 'wait', []]);
  });

  test('subscribes to the wakes of the streams while the app is built: the connection of messages asks for the channel as soon as the entrypoint connects, before the app is ready', async (t) => {
    const { fastify, fake } = await buildBusApp(t);
    const wakeChannel = fastify.redis.toChannel(REALTIME_WAKE_CHANNEL);

    await connectAppRedis(fastify);

    assert.ok(await waitFor(() => findCommand(fake, SUBSCRIBE, wakeChannel), 'the subscription to the wakes'));
  });

  test('wakes every stream of the user a wake names and no other, and logs each wake that names no user as a warn, without waking anyone', async (t) => {
    const { fastify, messages, sink } = await buildBusApp(t);
    const userId = uuidv7();
    const [first, second, other] = await openStreams(fastify, [
      createStream(fastify, { userId }),
      createStream(fastify, { userId }),
      createStream(fastify),
    ]);

    messages.set(fastify.redis.toChannel(REALTIME_WAKE_CHANNEL), [...UNREADABLE_WAKES, userId]);
    await connectAppRedis(fastify);
    // The wake of the user comes after the unreadable ones: by its pulls, those have been handled.
    await waitFor(() => first.calls.pulls > 0 && second.calls.pulls > 0, 'the pulls of the streams of the user');

    assert.deepEqual([first, second, other].map(({ calls }) => calls.pulls), [1, 1, 0]);
    assert.deepEqual(findLogLines(sink, UNREADABLE_MESSAGE).map((line) => line.level), UNREADABLE_WAKES.map(() => LOG_LEVEL.WARN));
    assert.deepEqual(findLogLines(sink, HANDLER_FAILED_MESSAGE), []);
  });

  test('ends with SESSION_REVOKED the streams of a session the registry learns is revoked, by a revocation of this process or by the message of another, and no other stream', async (t) => {
    const { fastify, messages } = await buildBusApp(t);
    const userId = uuidv7();
    const [own, told, kept] = await openStreams(fastify, [
      createStream(fastify, { userId }),
      createStream(fastify, { userId }),
      createStream(fastify, { userId }),
    ]);
    const revoked = { code: ERROR_CODE.SESSION_REVOKED };

    messages.set(fastify.redis.toChannel(REVOKE_CHANNEL), [JSON.stringify([told.connection.sid])]);
    await connectAppRedis(fastify);
    await waitFor(() => told.calls.ends.length > 0, 'the end of the stream whose session another process revoked');
    await runInApp(fastify, () => markSessionsRevoked([own.connection.sid]));

    assert.deepEqual([own, told, kept].map(({ calls }) => calls.ends), [[revoked], [revoked], []]);
    assert.equal(fastify.realtime.countConnections(), 1);
  });

  test('starts the heartbeat and the catch-up of the hub once the app is ready, the catch-up in the context of the app with the hub in it', async (t) => {
    const fastify = await buildDownApp(t, { realtime: { heartbeatInterval: TICK, catchUpInterval: TICK } });
    const [stream] = await openStreams(fastify, [createStream(fastify)]);

    await fastify.ready();
    await waitFor(() => stream.calls.beats > 0 && stream.calls.looks.length > 0, 'a beat and a look of the catch-up');

    const [look] = stream.calls.looks;

    assert.deepEqual(look.userIds, [stream.connection.userId]);
    assert.equal(look.context, fastify.context);
  });

  test('refuses to build with a config.realtime it cannot keep: a close of the streams not shorter than that of the app, a heartbeat of zero', async (t) => {
    await assert.rejects(buildDownApp(t, { realtime: { closeTimeout: APP_CLOSE_TIMEOUT } }), {
      name: 'TypeError',
      message: /closeTimeout to be shorter than config\.app\.closeTimeout/,
    });
    await assert.rejects(buildDownApp(t, { realtime: { heartbeatInterval: '0s' } }), {
      name: 'TypeError',
      message: /^config\.realtime requires .*heartbeatInterval.* to be above zero$/,
    });
  });
});

describe('realtime plugin: the close of the app', () => {
  // The server still listens in preClose, and Redis is still up: server.close() and the onClose hooks come after it.
  test('ends every stream in preClose, before server.close() waits for its connection, each with a hint of its own to come back within reconnectDelay and closeReconnectWindow, and leaves the channel of the wakes', async (t) => {
    const { fastify, fake } = await buildBusApp(t);
    const wakeChannel = fastify.redis.toChannel(REALTIME_WAKE_CHANNEL);

    await connectAppRedis(fastify);
    await waitFor(() => findCommand(fake, SUBSCRIBE, wakeChannel), 'the subscription to the wakes');
    await fastify.listen({ host: LOOPBACK, port: 0 });

    const streams = await openStreams(fastify, Array.from({ length: STREAM_COUNT }, () => createStream(fastify)));

    await fastify.close();

    const [min, max] = readCloseRetryRange(fastify.config.realtime);
    const hints = streams.flatMap(({ calls }) => calls.ends.map(({ retryMs }) => retryMs));

    assert.deepEqual(streams.map(({ calls }) => calls.ends.map((options) => Object.keys(options))), streams.map(() => [['retryMs']]));
    assert.deepEqual(streams.map(({ calls }) => calls.endStates), streams.map(() => [{ isListening: true, isRedisReady: true, isClosing: true }]));
    assert.ok(hints.every((retryMs) => Number.isInteger(retryMs) && retryMs >= min && retryMs <= max), `the hints ${hints} are not within ${min}..${max} ms`);
    assert.ok(new Set(hints).size > 1, `one hint for every stream: ${hints}`);
    assert.equal(fastify.realtime.countConnections(), 0);
    assert.ok(findCommand(fake, UNSUBSCRIBE, wakeChannel));
  });

  test('waits for the streams it has ended up to realtime.closeTimeout, then cuts the ones still open and names how many in a warn line: fastify.close() goes on only after that', async (t) => {
    const sink = createLogSink();
    const fastify = await buildDownApp(t, {
      realtime: { closeTimeout: SHORT_STREAM_CLOSE_TIMEOUT },
      logger: { level: 'warn', stream: sink.stream },
    });
    const [stuck, done] = await openStreams(fastify, [createStream(fastify, { isClosedOnEnd: false }), createStream(fastify)]);
    const { durationMs } = await timeIt(() => fastify.close());

    assert.deepEqual([stuck.calls.destroys, done.calls.destroys], [1, 0]);
    assert.ok(durationMs >= SHORT_STREAM_CLOSE_MS - EARLY_MS && durationMs < SHORT_STREAM_CLOSE_MS + LATE_MS, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, CLOSE_EXPIRED_MESSAGE).map((line) => [line.level, line.realtime]), [[LOG_LEVEL.WARN, { connectionCount: 1 }]]);
  });
});
