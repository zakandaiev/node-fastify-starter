import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { buildTestApp, readRequestId, successBody } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { issueFor } from '#root/tests/helper/guard.js';
import { toIdempotencyRecordKey } from '#root/tests/helper/idempotency.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { createTcpProxy, createTestRedis, FAST_RECONNECT } from '#root/tests/helper/redis.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import {
  ALIVE_MARK,
  connectAppRedis,
  LONG_MEMORY,
  toRegistryKey,
} from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const testRedis = await createTestRedis();

const ITEMS_URL = '/idempotency/items';
const SLOW_URL = '/idempotency/slow';
const FAILING_URL = '/idempotency/failing';
const SLOW_FAILING_URL = '/idempotency/slow-failing';
const FLAKY_URL = '/idempotency/flaky';

const KEY = '3d6f9b2e-8a4c-4e1f-b7d5-9c2a6e8f1b3d';
const OTHER_KEY = '9a1c3e5b-7d2f-4b6a-8e0c-1f3d5b7a9c2e';
const NAMESPACE = 'idempotency:';
const STORE_MARK = 'local current';
const ITEM_BODY = Object.freeze({ name: 'Anna' });

const { ttl: TTL, lease: LEASE } = createTestConfig().idempotency;
const SESSION_TTL_SECONDS = 600;
const RECORD_TTL_MS = 60_000;

// The clock of the Redis container steps back by seconds: a TTL is read with room on either side.
const TTL_TOLERANCE_MS = 5000;

// A resend has no line of its own: a line it would write comes well within this.
const RESEND_MS = 300;

// A command that hangs gives up soon, and so does the connection it hangs on.
const IMPATIENT = Object.freeze({ commandTimeout: '0.2s', socketTimeout: '0.2s', ...FAST_RECONNECT });

// A lease that runs out within a test: above twice the shortest transaction deadline the database config takes, which no
// route here waits for.
const SHORT_LEASE = Object.freeze({ idempotency: { lease: '2.5s' }, db: { transactionTimeout: '1.1s', lockWaitTimeout: '1s' } });

// The lease, and a step back of the clock of Redis on top of it.
const LEASE_CHECKS = 500;

const UNREADABLE_MESSAGE = 'Idempotency record is unreadable: the request runs unguarded';
const TAKEN_MESSAGE = 'Idempotency key was held by another run at the outcome: the request may have run twice';
const CLAIM_FAILED_MESSAGE = 'Idempotency key could not be claimed in Redis: the process holds it';
const STORE_FAILED_MESSAGE = 'Idempotent answer could not be stored in Redis: the process keeps it, and sends it again once Redis answers';

function createLatch() {
  const { promise, resolve } = Promise.withResolvers();

  return { promise, open: () => resolve(true) };
}

async function createItem(state, request, reply) {
  state.calls.push(request.id);

  return reply.created({ id: uuidv7(), name: request.body.name });
}

async function createSlowly(state, request, reply) {
  state.calls.push(request.id);
  await state.latch.promise;

  return reply.created({ id: uuidv7() });
}

async function fail(state, request) {
  state.calls.push(request.id);

  throw new Error('The run fails');
}

async function failSlowly(state, request) {
  state.calls.push(request.id);
  await state.latch.promise;

  throw new Error('The run fails');
}

// The first run waits and fails, any later one answers at once.
async function failFirst(state, request, reply) {
  state.calls.push(request.id);

  if (state.calls.length === 1) {
    await state.latch.promise;

    throw new Error('The first run fails');
  }

  return reply.created({ id: uuidv7() });
}

function declareRoutes(fastify, state) {
  const security = { auth: true, idempotency: true };

  [
    [ITEMS_URL, createItem],
    [SLOW_URL, createSlowly],
    [FAILING_URL, fail],
    [SLOW_FAILING_URL, failSlowly],
    [FLAKY_URL, failFirst],
  ].forEach(([url, handler]) => fastify.post(url, { security }, handler.bind(null, state)));
}

// Under the prefix of the file, so the keys go with it, and apart for each test.
function createAppPrefix() {
  return `${testRedis.keyPrefix}${uuidv7()}:`;
}

// The database is down: Redis alone tells a session is alive, and the memory of the process once it has.
async function openApp(t, {
  keyPrefix = createAppPrefix(),
  env = {},
  redis = {},
  ...sections
} = {}) {
  const sink = createLogSink();
  const state = { calls: [], latch: createLatch() };
  const fastify = await buildTestApp({
    ...sections,
    env: { ...(await createDownEnv()), ...env },
    redis: { ...redis, keyPrefix },
    auth: LONG_MEMORY,
    logger: { level: 'info', stream: sink.stream },
  });

  t.after(() => fastify.close());
  declareRoutes(fastify, state);
  await connectAppRedis(fastify);

  return {
    fastify,
    keyPrefix,
    sink,
    state,
  };
}

async function signInOn(app) {
  const userId = uuidv7();
  const sid = uuidv7();
  const { headers } = issueFor(app.fastify, [], { userId, sid });

  await testRedis.admin.set(toRegistryKey(app.keyPrefix, sid), ALIVE_MARK, 'EX', SESSION_TTL_SECONDS);

  return { userId, headers };
}

function send(app, user, url, { key = KEY, body = ITEM_BODY } = {}) {
  return app.fastify.inject({
    method: 'POST',
    url,
    payload: body,
    headers: { ...user.headers, [HEADER.IDEMPOTENCY_KEY]: key },
  });
}

function toRecordKey(keyPrefix, userId, key = KEY) {
  return toIdempotencyRecordKey(keyPrefix, userId, key);
}

async function readRecord(keyPrefix, userId, key = KEY) {
  const text = await testRedis.admin.get(toRecordKey(keyPrefix, userId, key));

  return text === null
    ? null
    : JSON.parse(text);
}

// The answer is stored after the client has it: what comes after waits for it.
function waitForAnswer(keyPrefix, userId, key = KEY) {
  return waitFor(async () => {
    const record = await readRecord(keyPrefix, userId, key);

    return record?.statusCode === undefined
      ? null
      : record;
  }, 'the answer in Redis');
}

function waitForGone(keyPrefix, userId, { key = KEY, checks } = {}) {
  return waitFor(async () => (await testRedis.admin.exists(toRecordKey(keyPrefix, userId, key))) === 0, 'the key to go', checks);
}

function waitForCalls(app, count) {
  return waitFor(() => app.state.calls.length === count, `${count} runs in the handler`);
}

function readCode(response) {
  return [response.statusCode, response.json().code];
}

// Redis through a proxy the test cuts, beside a process that reaches it directly, both on one prefix.
async function openCutAndDirect(t, redis = IMPATIENT) {
  const proxy = await createTcpProxy(t, getServiceAddress('redis'));
  const cut = await openApp(t, { env: proxy.env, redis });
  const direct = await openApp(t, { keyPrefix: cut.keyPrefix });
  const user = await signInOn(cut);

  return {
    proxy,
    cut,
    direct,
    user,
  };
}

// Every store script Redis runs on the record, as MONITOR sees it.
async function watchStores(t, recordKey) {
  const monitor = await testRedis.admin.monitor();
  const stores = [];

  monitor.on('monitor', (time, args) => {
    if (args.includes(recordKey) && args.some((arg) => arg.includes(STORE_MARK))) {
      stores.push(time);
    }
  });
  t.after(() => monitor.disconnect());

  return stores;
}

// New connections wait and the old ones go: the client is down until the test thaws the proxy.
function takeRedisAway(proxy) {
  proxy.freeze();
  proxy.kill();
}

describe('idempotency plugin on a Redis shared by processes', { skip: testRedis.skip }, () => {
  test('a second process replays the answer of the first, which Redis keeps for the ttl of the config without its meta', async (t) => {
    const first = await openApp(t);
    const second = await openApp(t, { keyPrefix: first.keyPrefix });
    const user = await signInOn(first);
    const answered = await send(first, user, ITEMS_URL);
    const record = await waitForAnswer(first.keyPrefix, user.userId);
    const replayed = await send(second, user, ITEMS_URL);
    const recordTtl = await testRedis.admin.pttl(toRecordKey(first.keyPrefix, user.userId));

    assert.equal(answered.statusCode, 201);
    assert.deepEqual({ statusCode: replayed.statusCode, body: replayed.json() }, { statusCode: 201, body: successBody(replayed, answered.json().data) });
    assert.deepEqual([first.state.calls.length, second.state.calls.length], [1, 0]);
    assert.deepEqual(omit(record, ['fingerprint']), { requestId: readRequestId(answered), statusCode: 201, envelope: { data: answered.json().data } });
    assert.ok(Math.abs(recordTtl - convertStringToMs(TTL)) < TTL_TOLERANCE_MS, String(recordTtl));
  });

  test('a run holds its key for the lease, and a retry to another process meanwhile is 409 REQUEST_IN_PROGRESS, then gets the answer', async (t) => {
    const first = await openApp(t);
    const second = await openApp(t, { keyPrefix: first.keyPrefix });
    const user = await signInOn(first);
    const pending = send(first, user, SLOW_URL);

    await waitForCalls(first, 1);

    const lock = await readRecord(first.keyPrefix, user.userId);
    const lockTtl = await testRedis.admin.pttl(toRecordKey(first.keyPrefix, user.userId));
    const meanwhile = await send(second, user, SLOW_URL);

    first.state.latch.open();

    const answered = await pending;

    await waitForAnswer(first.keyPrefix, user.userId);

    const replayed = await send(second, user, SLOW_URL);

    assert.deepEqual(Object.keys(lock).toSorted(), ['fingerprint', 'requestId']);
    assert.equal(lock.requestId, readRequestId(answered));
    assert.ok(Math.abs(lockTtl - convertStringToMs(LEASE)) < TTL_TOLERANCE_MS, String(lockTtl));
    assert.deepEqual([...readCode(meanwhile), meanwhile.headers[HEADER.RETRY_AFTER]], [409, ERROR_CODE.REQUEST_IN_PROGRESS, '1']);
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.deepEqual([first.state.calls.length, second.state.calls.length], [1, 0]);
  });

  test('the key under another request is 409 IDEMPOTENCY_KEY_REUSED in any process, and the key of another user is apart', async (t) => {
    const first = await openApp(t);
    const second = await openApp(t, { keyPrefix: first.keyPrefix });
    const [user, other] = await Promise.all([signInOn(first), signInOn(first)]);

    await send(first, user, ITEMS_URL);
    await waitForAnswer(first.keyPrefix, user.userId);

    const reused = await send(second, user, ITEMS_URL, { body: { name: 'Bohdan' } });
    const apart = await send(second, other, ITEMS_URL);

    assert.deepEqual(readCode(reused), [409, ERROR_CODE.IDEMPOTENCY_KEY_REUSED]);
    assert.equal(apart.statusCode, 201);
    assert.deepEqual([first.state.calls.length, second.state.calls.length], [1, 1]);
  });

  test('a 5xx releases the key in Redis, and the retry runs in any process', async (t) => {
    const first = await openApp(t);
    const second = await openApp(t, { keyPrefix: first.keyPrefix });
    const user = await signInOn(first);
    const failed = await send(first, user, FAILING_URL);

    await waitForGone(first.keyPrefix, user.userId);

    const retried = await send(second, user, FAILING_URL);

    await waitForGone(first.keyPrefix, user.userId);

    assert.deepEqual([failed.statusCode, retried.statusCode], [500, 500]);
    assert.deepEqual([first.state.calls.length, second.state.calls.length], [1, 1]);
  });

  test('a claim never takes the lock of another request, and a record nobody can read lets the request run unguarded and stays', async (t) => {
    const app = await openApp(t);
    const user = await signInOn(app);
    const records = {
      'locked-key': JSON.stringify({ requestId: uuidv7(), fingerprint: 'f'.repeat(64) }),
      'garbage-key': 'not a record',
      'failed-key': JSON.stringify({
        requestId: uuidv7(), fingerprint: 'f'.repeat(64), statusCode: 500, envelope: {},
      }),
      'text-key': JSON.stringify({
        requestId: uuidv7(), fingerprint: 'f'.repeat(64), statusCode: 201, envelope: 'x',
      }),
    };
    const keys = Object.keys(records);

    await Promise.all(keys.map((key) => testRedis.admin.set(toRecordKey(app.keyPrefix, user.userId, key), records[key], 'PX', RECORD_TTL_MS)));

    const reused = await send(app, user, ITEMS_URL, { key: 'locked-key' });
    const unguarded = await mapSeries(['garbage-key', 'failed-key', 'text-key'], (key) => send(app, user, ITEMS_URL, { key }));

    assert.deepEqual(readCode(reused), [409, ERROR_CODE.IDEMPOTENCY_KEY_REUSED]);
    assert.deepEqual(unguarded.map((response) => response.statusCode), [201, 201, 201]);
    assert.equal(app.state.calls.length, 3);
    assert.deepEqual(await testRedis.admin.mget(keys.map((key) => toRecordKey(app.keyPrefix, user.userId, key))), Object.values(records));
    assert.equal(findLogLines(app.sink, UNREADABLE_MESSAGE).length, 3);
  });

  test('a lease that ran out with nobody behind it still leaves the late answer for a retry', async (t) => {
    const app = await openApp(t, SHORT_LEASE);
    const user = await signInOn(app);
    const pending = send(app, user, SLOW_URL);

    await waitForCalls(app, 1);
    await waitForGone(app.keyPrefix, user.userId, { checks: LEASE_CHECKS });
    app.state.latch.open();

    const answered = await pending;
    const record = await waitForAnswer(app.keyPrefix, user.userId);
    const replayed = await send(app, user, SLOW_URL);

    assert.equal(record.requestId, readRequestId(answered));
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.equal(app.state.calls.length, 1);
  });

  test('a lease that ran out with a retry from another process behind it lets both run: one answer stays, the other run says it may have run twice, and every process replays the answer that stayed', async (t) => {
    const first = await openApp(t, SHORT_LEASE);
    const second = await openApp(t, { ...SHORT_LEASE, keyPrefix: first.keyPrefix });
    const user = await signInOn(first);
    const firstPending = send(first, user, SLOW_URL);

    await waitForCalls(first, 1);
    await waitForGone(first.keyPrefix, user.userId, { checks: LEASE_CHECKS });

    const secondPending = send(second, user, SLOW_URL);

    await waitForCalls(second, 1);
    [first, second].forEach((app) => app.state.latch.open());

    const responses = await Promise.all([firstPending, secondPending]);
    const ids = responses.map((response) => readRequestId(response));
    const record = await waitForAnswer(first.keyPrefix, user.userId);
    const lines = await waitFor(() => {
      const taken = [first, second].flatMap((app) => findLogLines(app.sink, TAKEN_MESSAGE));

      return taken.length === 0
        ? null
        : taken;
    }, 'the line of the run that lost');

    const kept = responses[ids.indexOf(record.requestId)].json().data;
    const retries = await mapSeries([first, second], (app) => send(app, user, SLOW_URL));

    assert.ok(ids.includes(record.requestId), record.requestId);
    assert.deepEqual([...ids].toSorted(), [record.requestId, lines[0].requestId].toSorted());
    assert.equal(lines.length, 1);
    assert.deepEqual(retries.map((response) => response.json().data), [kept, kept]);
  });

  test('a claim whose reply the connection lost lands in Redis all the same, and the outcome puts the answer in its place once Redis is back', async (t) => {
    const {
      proxy, cut, direct, user,
    } = await openCutAndDirect(t, FAST_RECONNECT);

    proxy.cutAnswerTo((bytes) => bytes.includes(NAMESPACE) && bytes.includes('\r\nNX\r\n'));

    const answered = await send(cut, user, ITEMS_URL);
    const record = await waitForAnswer(cut.keyPrefix, user.userId);
    const replayed = await send(direct, user, ITEMS_URL);

    assert.equal(answered.statusCode, 201);
    assert.equal(record.requestId, readRequestId(answered));
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.deepEqual([cut.state.calls.length, direct.state.calls.length], [1, 0]);
    assert.equal(findLogLines(cut.sink, CLAIM_FAILED_MESSAGE).length, 1);
  });

  test('a store whose reply the connection lost is sent again once Redis is back, finds its own answer and says nothing of a second run', async (t) => {
    const { proxy, cut, user } = await openCutAndDirect(t, FAST_RECONNECT);
    const stores = await watchStores(t, toRecordKey(cut.keyPrefix, user.userId));

    proxy.cutAnswerTo((bytes) => bytes.includes(STORE_MARK));

    const answered = await send(cut, user, ITEMS_URL);
    const record = await waitForAnswer(cut.keyPrefix, user.userId);

    await waitFor(() => cut.fastify.redis.isReady(), 'the client to come back');
    await send(cut, user, ITEMS_URL);
    await waitFor(() => stores.length === 2, 'the store sent again');
    await sleep(RESEND_MS);

    assert.equal(record.requestId, readRequestId(answered));
    assert.equal(findLogLines(cut.sink, STORE_FAILED_MESSAGE).length, 1);
    assert.deepEqual(findLogLines(cut.sink, TAKEN_MESSAGE), []);
  });

  test('an answer Redis did not take, its connection cut, reaches it once Redis is back: until then another process meets the lock, then it replays the answer', async (t) => {
    const {
      proxy, cut, direct, user,
    } = await openCutAndDirect(t);
    const pending = send(cut, user, SLOW_URL);

    await waitForCalls(cut, 1);
    takeRedisAway(proxy);
    cut.state.latch.open();

    const answered = await pending;

    await waitFor(() => findLogLines(cut.sink, STORE_FAILED_MESSAGE).length === 1, 'the store that failed');

    const meanwhile = await send(direct, user, SLOW_URL);

    proxy.thaw();

    const record = await waitForAnswer(cut.keyPrefix, user.userId);
    const replayed = await send(direct, user, SLOW_URL);

    assert.deepEqual(readCode(meanwhile), [409, ERROR_CODE.REQUEST_IN_PROGRESS]);
    assert.equal(record.requestId, readRequestId(answered));
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.deepEqual([cut.state.calls.length, direct.state.calls.length], [1, 0]);
  });

  test('a release Redis did not take, its connection cut, reaches it once Redis is back: until then another process meets the lock, then the retry runs', async (t) => {
    const {
      proxy, cut, direct, user,
    } = await openCutAndDirect(t);
    const pending = send(cut, user, SLOW_FAILING_URL);

    await waitForCalls(cut, 1);
    takeRedisAway(proxy);
    cut.state.latch.open();

    const failed = await pending;
    const meanwhile = await send(direct, user, SLOW_FAILING_URL);

    proxy.thaw();
    await waitForGone(cut.keyPrefix, user.userId);
    direct.state.latch.open();

    const retried = await send(direct, user, SLOW_FAILING_URL);

    assert.deepEqual([failed.statusCode, ...readCode(meanwhile), retried.statusCode], [500, 409, ERROR_CODE.REQUEST_IN_PROGRESS, 500]);
    assert.deepEqual([cut.state.calls.length, direct.state.calls.length], [1, 1]);
  });

  test('a release and a later answer of one key that Redis did not take go there in that order: the answer stays for every process', async (t) => {
    const {
      proxy, cut, direct, user,
    } = await openCutAndDirect(t);
    const pending = send(cut, user, FLAKY_URL);

    await waitForCalls(cut, 1);
    takeRedisAway(proxy);
    cut.state.latch.open();

    const failed = await pending;
    const answered = await send(cut, user, FLAKY_URL);

    proxy.thaw();

    const record = await waitForAnswer(cut.keyPrefix, user.userId);
    const replayed = await send(direct, user, FLAKY_URL);

    assert.deepEqual([failed.statusCode, answered.statusCode], [500, 201]);
    assert.equal(record.requestId, readRequestId(answered));
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.deepEqual([cut.state.calls.length, direct.state.calls.length], [2, 0]);
    assert.deepEqual(findLogLines(cut.sink, TAKEN_MESSAGE), []);
  });

  test('an answer Redis refused on a connection that stays up goes there on the next request to its process, a retry of its own key too', async (t) => {
    const first = await openApp(t);
    const second = await openApp(t, { keyPrefix: first.keyPrefix });
    const user = await signInOn(first);
    const recordKey = toRecordKey(first.keyPrefix, user.userId);
    const pending = send(first, user, SLOW_URL);

    await waitForCalls(first, 1);
    await testRedis.admin.multi().del(recordKey).hset(recordKey, 'field', 'value').exec();
    first.state.latch.open();

    const answered = await pending;

    await waitFor(() => findLogLines(first.sink, STORE_FAILED_MESSAGE).length === 1, 'the store Redis refused');
    await testRedis.admin.del(recordKey);

    const fromMemory = await send(first, user, SLOW_URL);
    const record = await waitForAnswer(first.keyPrefix, user.userId);
    const replayed = await send(second, user, SLOW_URL);

    assert.equal(record.requestId, readRequestId(answered));
    assert.deepEqual([fromMemory.json().data, replayed.json().data], [answered.json().data, answered.json().data]);
    assert.deepEqual([first.state.calls.length, second.state.calls.length], [1, 0]);
  });

  test('while Redis is away the process still sees its own runs: a retry of a run in flight is 409, and of a run that answered gets the answer', async (t) => {
    const { proxy, cut, user } = await openCutAndDirect(t);
    const answered = await send(cut, user, ITEMS_URL, { key: OTHER_KEY });

    await waitForAnswer(cut.keyPrefix, user.userId, OTHER_KEY);

    const pending = send(cut, user, SLOW_URL);

    await waitForCalls(cut, 2);
    takeRedisAway(proxy);

    const meanwhile = await send(cut, user, SLOW_URL);
    const replayed = await send(cut, user, ITEMS_URL, { key: OTHER_KEY });

    cut.state.latch.open();
    await pending;

    assert.deepEqual(readCode(meanwhile), [409, ERROR_CODE.REQUEST_IN_PROGRESS]);
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.equal(cut.state.calls.length, 2);
  });

  test('while Redis hangs the process holds the key in its memory: the request runs once, and a retry to the process gets its answer', async (t) => {
    const proxy = await createTcpProxy(t, getServiceAddress('redis'));
    const app = await openApp(t, { env: proxy.env, redis: IMPATIENT });
    const user = await signInOn(app);
    const warmed = await send(app, user, ITEMS_URL, { key: 'warm-key' });

    proxy.freeze();

    const [answered, replayed] = await mapSeries([1, 2], () => send(app, user, ITEMS_URL));

    assert.deepEqual([warmed.statusCode, answered.statusCode, replayed.statusCode], [201, 201, 201]);
    assert.deepEqual(replayed.json().data, answered.json().data);
    assert.equal(app.state.calls.length, 2);
  });
});
