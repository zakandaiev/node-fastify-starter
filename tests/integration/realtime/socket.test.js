import { revokeSession } from '#core/auth/session.js';
import { createQuery } from '#core/db/query.js';
import { withTransaction } from '#core/db/transaction.js';
import { defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SCOPE } from '#enums/scope.js';
import { SOCKET_CLOSE_CODE, SOCKET_FRAME_TYPE } from '#enums/socket.js';
import { insertGroup } from '#modules/groups/groups.repository.js';
import { errorBody } from '#root/tests/helper/app.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestDb, SMALL_POOL } from '#root/tests/helper/db.js';
import { assertRefused } from '#root/tests/helper/guard.js';
import { findLogLines, forgetLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis, REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import {
  GROUPS_URL,
  openLoggedRouteApp,
  openRouteApp,
  send,
  signInAs,
} from '#root/tests/helper/route.js';
import {
  findGroupId,
  insertUser,
  LONG_MEMORY,
  openLoggedApp,
  readAppRows,
  runInApp,
  signIn,
  toRegistryKey,
} from '#root/tests/helper/session.js';
import { readEventStream } from '#root/tests/helper/sse.js';
import { openSocket, upgradeRaw } from '#root/tests/helper/websocket.js';
import * as groupSchema from '#schemas/entity/group.js';
import * as userSchema from '#schemas/entity/user.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, convertStringToWholeSeconds } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const LOOPBACK = '127.0.0.1';
const SWITCHING_PROTOCOLS = 101;

const SOCKET_URL = '/api/v1/socket-test';
const STREAM_URL = '/api/v1/notifications/stream';

// The channel of src/core/auth/registry.js: every app subscribes to it at its build.
const REVOKE_CHANNEL = 'auth:revoke';

const OPENED_MESSAGE = 'A socket opened';
const CLOSED_MESSAGE = 'A socket closed';
const REQUEST_FAILED_MESSAGE = 'Request failed';
const CONNECTIONS_CUT_MESSAGE = 'The close cut the connections that had not ended in time';
const HANDLERS_CUT_MESSAGE = 'The close stopped waiting for the handlers still running';

const WHO = 'who';
const GROUP_ADD = 'group.add';

const UNIQUE_OPERATOR = 'unique';

const TOO_MANY = Object.freeze({ statusCode: 429, code: 'RATE_LIMIT_ERROR', message: 'Rate limit exceeded' });

// A process takes a session it has found alive for alive a millisecond: the check of every message asks Redis, and the
// database when Redis holds no mark.
const FORGETFUL = Object.freeze({ registryMemoryTtl: '0.001s' });
const FORGETFUL_MS = convertStringToMs(FORGETFUL.registryMemoryTtl);

// A revocation the registry hears nothing of: no message, and no mark.
const REVOKE_ROW_SQL = 'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = :sid';
const USER_SQL = 'SELECT id FROM users WHERE id = :id';

// A close that waits for no socket: well below app.closeTimeout, and above the scheduling of a loaded machine.
const CLOSE_LIMIT_MS = 1500;

// A socket that a regression never closes fails its test at this, instead of holding the run.
const HANG_TIMEOUT_MS = 20_000;

const WHO_SCHEMA = createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'] }).build();
const GROUP_ADD_SCHEMA = createSchema(groupSchema)
  .body(['slug', 'name'], { required: ['slug', 'name'] })
  .response(HTTP_STATUS.OK, { data: ['id', 'slug'] })
  .build();

// The keys and the channels of one test: no app of another test hears its revocations or counts among its listeners.
function isolateRedis(sections = {}) {
  return { ...sections, keyPrefix: `${testRedis.keyPrefix}${uuidv7()}:` };
}

async function countListeners(fastify, channel) {
  const [, count] = await testRedis.admin.pubsub('NUMSUB', fastify.redis.toChannel(channel));

  return count;
}

// A message published before Redis counts a subscription is lost: every app subscribes on its own connection.
function waitForListeners(fastify, count, channels) {
  return Promise.all(channels.map((channel) => waitFor(async () => (await countListeners(fastify, channel)) === count, `${count} listeners of ${channel}`)));
}

// Before the app is built, so before its close: node:test runs t.after hooks in the order they came, and the close of
// the app waits for every socket still open.
function trackClients(t) {
  const clients = new Set();

  t.after(() => Promise.all([...clients].map((client) => client.terminate())));

  return clients;
}

function recordedWho(calls) {
  function who(socket) {
    calls.push(socket.user.id);

    return { id: socket.user.id };
  }

  return { schema: WHO_SCHEMA, handler: who };
}

// A write as a module makes it, through the database of the context the handler runs in.
function addGroup(socket, data) {
  return withTransaction(() => insertGroup({ id: uuidv7(), ...data }));
}

// The socket route of a test, declared on the built app before it listens.
async function serveSocket(opened, definition, clients) {
  const { fastify } = opened;

  fastify.get(SOCKET_URL, {
    websocket: true,
    security: { auth: true, rateLimit: fastify.config.rateLimit.routes.stream },
  }, defineSocket(definition));
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return { ...opened, clients, port: fastify.server.address().port };
}

async function openSocketApp(t, definition, { redis = isolateRedis(), ...sections } = {}) {
  const clients = trackClients(t);

  return serveSocket(await openLoggedRouteApp(t, testDb, { ...sections, redis }), definition, clients);
}

// As the entrypoint starts it while Redis is away: its client is told to connect, and never gets ready.
async function openRedisDownSocketApp(t, definition, sections = {}) {
  const clients = trackClients(t);
  const opened = await openLoggedApp(t, testDb, { ...sections, env: REDIS_DOWN_ENV, db: SMALL_POOL });

  opened.fastify.redis.connect();

  return serveSocket(opened, definition, clients);
}

async function connect(app, device) {
  const client = openSocket(`ws://${LOOPBACK}:${app.port}${SOCKET_URL}`, { headers: device.bearer });

  app.clients.add(client);
  await client.opened;

  return client;
}

// A refusal resolves once the server has ended the connection; a socket it lets open goes with the test.
async function upgrade(app, device) {
  const answer = await upgradeRaw(app.port, { path: SOCKET_URL, headers: device.bearer });

  if (answer.statusCode === SWITCHING_PROTOCOLS) {
    app.clients.add({ terminate: () => answer.destroy() });
  }

  return answer;
}

// The last check of the session is remembered for FORGETFUL_MS from its start: past that, the next one asks again.
function waitOutMemory() {
  const startedAt = performance.now();

  return waitFor(() => performance.now() > startedAt + FORGETFUL_MS, 'the registry to forget the last check');
}

function streamRequest() {
  return { method: 'GET', url: STREAM_URL };
}

// A stream as inject() gives it, read as it comes. Its abort is a hook made after the close of the app: the close ends it
// first.
async function openStream(t, fastify, device) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const response = await fastify.inject({
    ...streamRequest(),
    headers: device.bearer,
    payloadAsStream: true,
    signal: controller.signal,
  });

  assert.equal(response.statusCode, 200);

  return readEventStream(response.stream());
}

function hasId(id) {
  return (frame) => frame.id === id;
}

function replyOf(type, id, data) {
  return {
    type,
    id,
    status: 'success',
    data,
  };
}

function closeOf(code, reason) {
  return { code, reason, wasClean: true };
}

function closedLineOf(code, reason, messageCount) {
  return {
    code,
    reason,
    isClosedByServer: true,
    messageCount,
  };
}

// The line of a close comes once the server has its close event, a moment after the client has its own.
function waitForClosedLines(sink, count) {
  return waitFor(() => {
    const lines = findLogLines(sink, CLOSED_MESSAGE);

    return lines.length === count && lines.map((line) => omit(line.realtime, ['durationMs']));
  }, `${count} close lines`);
}

function describeRefusal(answer) {
  return {
    statusCode: answer.statusCode,
    body: JSON.parse(answer.body),
    retryAfter: answer.headers[HEADER.RETRY_AFTER],
    isEnded: answer.isEnded,
  };
}

function createSlug(word) {
  return `${word}-${uuidv7()}`;
}

describe('a socket route: the session behind a socket', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a revocation in another process closes the socket of the session at once with 4401 SESSION_REVOKED through its message, though this process still remembers the session alive, while the socket of another session of the user stays and answers', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const redis = isolateRedis();
    const calls = [];
    const app = await openSocketApp(t, { messages: { [WHO]: recordedWho(calls) } }, { redis, auth: LONG_MEMORY });
    const other = await openRouteApp(t, testDb, { redis, auth: LONG_MEMORY });

    await waitForListeners(app.fastify, 2, [REVOKE_CHANNEL]);

    const userId = await insertUser(other);
    const [revoked, kept] = [await signIn(other, { userId }), await signIn(other, { userId })];
    const ending = await connect(app, revoked);
    const going = await connect(app, kept);

    assert.equal(await runInApp(other, () => revokeSession({ sid: revoked.sid, userId })), true);
    assert.deepEqual(await ending.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));
    assert.deepEqual(await waitForClosedLines(app.sink, 1), [closedLineOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED, 0)]);

    going.send({ type: WHO, id: 'w-1' });

    assert.deepEqual(await going.nextFrame(hasId('w-1')), replyOf(WHO, 'w-1', { id: userId }));
    assert.deepEqual([calls, ending.frames, app.fastify.realtime.countConnections()], [[userId], [], 1]);
  });

  test('a session revoked in the database alone, with no message and no mark in Redis, keeps its socket until the next message, whose check reads the row and closes the socket with 4401 SESSION_REVOKED before the handler runs', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const calls = [];
    const app = await openSocketApp(t, { messages: { [WHO]: recordedWho(calls) } }, { auth: FORGETFUL });
    const device = await signIn(app.fastify);
    const client = await connect(app, device);

    await readAppRows(app.fastify, REVOKE_ROW_SQL, { sid: device.sid });
    await testRedis.admin.unlink(toRegistryKey(app.fastify.config.redis.keyPrefix, device.sid));
    await waitOutMemory();

    assert.equal(app.fastify.realtime.countConnections(), 1, 'Nothing tells a socket of its session until a message asks');

    client.send({ type: WHO, id: 'w-1' });

    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));
    assert.deepEqual(await waitForClosedLines(app.sink, 1), [closedLineOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED, 1)]);
    assert.deepEqual([calls, client.frames, app.fastify.realtime.countConnections()], [[], [], 0]);
  });

  test('with Redis down the check of each message reads the session row: a message of a live session is answered, and once the row is revoked by hand the next one closes the socket with 4401 SESSION_REVOKED', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const calls = [];
    const app = await openRedisDownSocketApp(t, { messages: { [WHO]: recordedWho(calls) } }, { auth: FORGETFUL });
    const device = await signIn(app.fastify);
    const client = await connect(app, device);

    await waitOutMemory();
    client.send({ type: WHO, id: 'w-1' });

    const reply = await client.nextFrame(hasId('w-1'));

    await readAppRows(app.fastify, REVOKE_ROW_SQL, { sid: device.sid });
    await waitOutMemory();
    client.send({ type: WHO, id: 'w-2' });

    assert.deepEqual(reply, replyOf(WHO, 'w-1', { id: device.userId }));
    assert.deepEqual(await client.closed, closeOf(SOCKET_CLOSE_CODE.UNAUTHORIZED, ERROR_CODE.SESSION_REVOKED));
    assert.deepEqual([calls, client.frames.length, app.fastify.redis.isReady()], [[device.userId], 1, false]);
  });
});

describe('a socket route: the caps it shares with the streams', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a stream of the inbox and the sockets of a user share maxConnectionsPerUser: past it a socket is refused before the 101 with the 429 envelope, Retry-After of reconnectDelay and a FIN, and a stream with the same 429; the place a socket leaves lets the next one in', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const app = await openSocketApp(t, { messages: { [WHO]: recordedWho([]) } }, { realtime: { maxConnectionsPerUser: 2 } });
    const userId = await insertUser(app.fastify);
    const [streamed, opened, late] = await mapSeries(Array.from({ length: 3 }), () => signIn(app.fastify, { userId }));
    const reader = await openStream(t, app.fastify, streamed);
    const client = await connect(app, opened);
    const refusedSocket = await upgrade(app, late);
    const refusedStream = await send(app.fastify, late, streamRequest());
    const retryAfter = String(convertStringToWholeSeconds(app.fastify.config.realtime.reconnectDelay));

    assert.equal(refusedSocket.statusCode, TOO_MANY.statusCode);
    assert.deepEqual(describeRefusal(refusedSocket), {
      statusCode: TOO_MANY.statusCode,
      body: errorBody(refusedSocket, TOO_MANY.code, TOO_MANY.message),
      retryAfter,
      isEnded: true,
    });
    assertRefused([refusedStream], { ...TOO_MANY, retryAfter });
    assert.equal(app.fastify.realtime.countConnections(), 2);

    await client.close();
    await waitFor(() => app.fastify.realtime.countConnections() === 1, 'the hub to let the socket go');

    const reopened = await connect(app, late);

    reopened.send({ type: WHO, id: 'w-1' });

    assert.deepEqual(await reopened.nextFrame(hasId('w-1')), replyOf(WHO, 'w-1', { id: userId }));
    assert.deepEqual([app.fastify.realtime.countConnections(), reader.isEnded], [2, false]);
  });
});

describe('a socket route: what its handlers write', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a message whose handler meets a unique index gets an error frame with the body of the 422 a route answers for the same duplicate, VALIDATION_ERROR naming the column, its value and the operator unique, and the id of the upgrade; the socket stays and the next message is answered', async (t) => {
    const app = await openSocketApp(t, { messages: { [GROUP_ADD]: { schema: GROUP_ADD_SCHEMA, handler: addGroup } } });
    const manager = await signInAs(app.fastify, [SCOPE.GROUPS_MANAGE]);
    const client = await connect(app, await signIn(app.fastify));
    const [slug, freeSlug] = [createSlug('taken'), createSlug('free')];

    client.send({ type: GROUP_ADD, id: 'g-1', data: { slug, name: 'First' } });
    client.send({ type: GROUP_ADD, id: 'g-2', data: { slug, name: 'Second' } });
    client.send({ type: GROUP_ADD, id: 'g-3', data: { slug: freeSlug, name: 'Third' } });
    await client.nextFrame(hasId('g-3'));

    const [created, failure, next] = client.frames;
    const response = await send(app.fastify, manager, { method: 'POST', url: GROUPS_URL, payload: { slug, name: 'Another' } });
    const [opened] = findLogLines(app.sink, OPENED_MESSAGE);
    const failed = findLogLines(app.sink, REQUEST_FAILED_MESSAGE).filter((line) => line.requestId === opened.requestId);

    assert.equal(response.statusCode, HTTP_STATUS.UNPROCESSABLE_ENTITY, response.body);
    assert.deepEqual(response.json().validation, [{
      column: 'slug',
      columnValue: slug,
      operator: UNIQUE_OPERATOR,
      operatorValue: null,
    }]);
    assert.deepEqual(omit(failure, ['type', 'id', 'meta']), omit(response.json(), ['meta']));
    assert.deepEqual([failure.type, failure.id, failure.meta], [SOCKET_FRAME_TYPE.ERROR, 'g-2', { requestId: opened.requestId }]);
    assert.deepEqual(failed.map((line) => [line.level, line.err.type]), [[LOG_LEVEL.WARN, 'DbError']]);
    assert.deepEqual(created, replyOf(GROUP_ADD, 'g-1', { id: await findGroupId(app.fastify, slug), slug }));
    assert.deepEqual(next, replyOf(GROUP_ADD, 'g-3', { id: await findGroupId(app.fastify, freeSlug), slug: freeSlug }));
    assert.equal(app.fastify.realtime.countConnections(), 1);
  });
});

describe('a socket route: the close of the app', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a close on a real listen() sends every socket 1001 SERVICE_UNAVAILABLE_ERROR, clean, and waits for each onClose, which still reads the database: it takes under 1.5 s, and writes neither the line of connections cut nor that of handlers it stopped waiting for', async (t) => {
    const entered = [];
    const reads = [];
    const latch = Promise.withResolvers();

    // Held until the close has reached every onClose: a close that did not wait for them would end the pool first.
    async function readUser(socket) {
      entered.push(socket.user.id);
      await latch.promise;

      const query = await createQuery(USER_SQL, { id: socket.user.id }).execute();

      reads.push(query.fetch());
    }

    t.after(() => latch.resolve(true));

    const app = await openSocketApp(t, { messages: { [WHO]: recordedWho([]) }, onClose: readUser });
    const devices = await mapSeries(Array.from({ length: 2 }), () => signIn(app.fastify));
    const clients = await Promise.all(devices.map((device) => connect(app, device)));

    forgetLines(app.sink);

    const closing = timeIt(() => app.fastify.close());

    await waitFor(() => entered.length === devices.length, 'the onClose of every socket to start');
    latch.resolve(true);

    const { durationMs } = await closing;
    const closes = await Promise.all(clients.map((client) => client.closed));

    assert.deepEqual(closes, clients.map(() => closeOf(SOCKET_CLOSE_CODE.GOING_AWAY, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR)));
    assert.ok(durationMs < CLOSE_LIMIT_MS, `the close took ${durationMs} ms`);
    assert.deepEqual(reads.map((row) => row.id).toSorted(), devices.map((device) => device.userId).toSorted());
    assert.deepEqual(
      findLogLines(app.sink, CLOSED_MESSAGE).map((line) => omit(line.realtime, ['durationMs'])),
      clients.map(() => closedLineOf(SOCKET_CLOSE_CODE.GOING_AWAY, ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, 0)),
    );
    assert.deepEqual([
      ...findLogLines(app.sink, CONNECTIONS_CUT_MESSAGE),
      ...findLogLines(app.sink, HANDLERS_CUT_MESSAGE),
      ...findLogLines(app.sink, REQUEST_FAILED_MESSAGE),
    ], []);
    assert.equal(app.fastify.realtime.countConnections(), 0);
  });
});
