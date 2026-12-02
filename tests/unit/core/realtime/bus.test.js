import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { readWakeMessage, wakeStreams } from '#core/realtime/bus.js';
import { createRedis } from '#core/redis/index.js';
import { createTestConfig, PROCESS_KEY_PREFIX } from '#root/tests/helper/config.js';
import { typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import {
  createFakeRedis,
  REDIS_DOWN_ENV,
  toRespError,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const LABEL = 'Redis';
const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';

// The name itself, not the constant: processes of two versions of a rolling deploy must ring the same bell.
const CHANNEL = `${PROCESS_KEY_PREFIX}realtime:wake`;

const HEARD = `:1${CRLF}`;
const REFUSED = toRespError('NOPERM this user has no permissions to run this command');

const PUBLISH_FAILED_MESSAGE = 'Redis publish failed';
const UUID_REFUSAL = 'wakeStreams(userId) requires the UUID of a user';

// A process as the API runs it, or as the worker does without the hub of streams, with a log the test reads. Its Redis
// is told to connect, as the entrypoint does: down by default.
function openProcess(t, { env = REDIS_DOWN_ENV, hasRedis = true, hasStreams = true } = {}) {
  const sink = createLogSink();
  const config = createTestConfig({ env, logger: { level: 'info', stream: sink.stream } });
  const { cache, ...main } = config.redis;
  const log = createLogger(config.logger);
  const redis = hasRedis
    ? createRedis(main, { log, label: LABEL })
    : null;
  const realtime = hasStreams
    ? { wake: t.mock.fn(() => true) }
    : null;
  const context = createContext({
    config,
    log,
    redis,
    realtime,
  });

  if (redis) {
    t.after(() => redis.close());
    redis.connect();
  }

  function wake(userId) {
    return runInContext(context, () => wakeStreams(userId));
  }

  return {
    sink,
    redis,
    realtime,
    wake,
  };
}

async function openOnFake(t, respond, options = {}) {
  const fake = await createFakeRedis(t, respond);
  const opened = openProcess(t, { ...options, env: { APP_REDIS_HOST: LOOPBACK, APP_REDIS_PORT: String(fake.port) } });

  await waitUntilReady(opened.redis);

  return { ...opened, fake };
}

function answerPublish(reply) {
  return ([name]) => (name.toLowerCase() === 'publish'
    ? reply
    : null);
}

function listPublished(fake) {
  return fake.commands.filter(([name]) => name.toLowerCase() === 'publish');
}

function listLocalWakes(realtime) {
  return realtime.wake.mock.calls.map((call) => call.arguments);
}

describe('wakeStreams', () => {
  test('requires the UUID of a user in lower case, and neither publishes nor wakes anything without one', async (t) => {
    const { fake, realtime, wake } = await openOnFake(t, answerPublish(HEARD));

    await Promise.all(['not-a-uuid', uuidv7().toUpperCase(), '', undefined, null, 42].map((userId) => assert.rejects(wake(userId), typeErrorOf(UUID_REFUSAL))));

    assert.deepEqual(listPublished(fake), []);
    assert.deepEqual(listLocalWakes(realtime), []);
  });

  test('publishes the id of the user on realtime:wake under the key prefix and gives true: the streams of its own process hear it from Redis, not from a wake of their own', async (t) => {
    const userId = uuidv7();
    const { fake, realtime, wake } = await openOnFake(t, answerPublish(HEARD));

    assert.equal(await wake(userId), true);
    assert.deepEqual(listPublished(fake), [['publish', CHANNEL, userId]]);
    assert.deepEqual(listLocalWakes(realtime), []);
  });

  test('publishes in a process without streams, such as the worker, and gives true', async (t) => {
    const userId = uuidv7();
    const { fake, wake } = await openOnFake(t, answerPublish(HEARD), { hasStreams: false });

    assert.equal(await wake(userId), true);
    assert.deepEqual(listPublished(fake), [['publish', CHANNEL, userId]]);
  });

  test('wakes the streams of its own process at once, once, when Redis is down, and gives false: the other processes were not told', async (t) => {
    const userId = uuidv7();
    const { realtime, wake } = openProcess(t);

    assert.equal(await wake(userId), false);
    assert.deepEqual(listLocalWakes(realtime), [[userId]]);
  });

  test('wakes the streams of its own process at once, once, in a process without Redis, and gives false', async (t) => {
    const userId = uuidv7();
    const { realtime, wake } = openProcess(t, { hasRedis: false });

    assert.equal(await wake(userId), false);
    assert.deepEqual(listLocalWakes(realtime), [[userId]]);
  });

  test('wakes the streams of its own process at once, once, when Redis refuses the publish, gives false and logs the refusal', async (t) => {
    const userId = uuidv7();
    const {
      fake, realtime, sink, wake,
    } = await openOnFake(t, answerPublish(REFUSED));

    assert.equal(await wake(userId), false);
    assert.deepEqual(listPublished(fake), [['publish', CHANNEL, userId]]);
    assert.deepEqual(listLocalWakes(realtime), [[userId]]);
    assert.deepEqual(findLogLines(sink, PUBLISH_FAILED_MESSAGE).map((line) => line.level), [LOG_LEVEL.ERROR]);
  });

  test('gives false and throws nothing in a process without streams whose Redis is down or missing', async (t) => {
    const [down, missing] = [openProcess(t, { hasStreams: false }), openProcess(t, { hasRedis: false, hasStreams: false })];

    assert.deepEqual([await down.wake(uuidv7()), await missing.wake(uuidv7())], [false, false]);
  });
});

describe('readWakeMessage', () => {
  test('gives back the id of a user', () => {
    const userId = uuidv7();

    assert.equal(readWakeMessage(userId), userId);
  });

  test('gives null for anything else: an empty message, an id in capitals or with spaces or a line break, JSON of an id, a number or nothing', () => {
    const userId = uuidv7();
    const junk = [
      '',
      userId.toUpperCase(),
      ` ${userId}`,
      `${userId}\n`,
      JSON.stringify(userId),
      JSON.stringify([userId]),
      JSON.stringify({ userId }),
      '42',
      42,
      null,
      undefined,
    ];

    assert.deepEqual(junk.map((message) => readWakeMessage(message)), junk.map(() => null));
  });
});
