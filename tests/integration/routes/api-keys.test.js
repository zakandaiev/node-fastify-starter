import { AUDIT_ACTION } from '#enums/audit-action.js';
import { HEADER } from '#enums/header.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import { KEY_REGEXP, toKeyBearer } from '#root/tests/helper/api-key.js';
import { successBody } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestDb, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { NO_STORE } from '#root/tests/helper/guard.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertChallenged,
  assertError,
  assertForbidden,
  assertNoContent,
  assertNotFound,
  blockByHand,
  blockRequest,
  deleteUserRequest,
  GROUPS_URL,
  LOOPBACK,
  ME_URL,
  openRouteApp,
  patchUserRequest,
  readStatuses,
  send,
  signInAs,
  unblockRequest,
  USERS_URL,
} from '#root/tests/helper/route.js';
import {
  createUser,
  grantActorScopes,
  insertUser,
  readAppRows,
  readState,
  signIn,
} from '#root/tests/helper/session.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { sortBy } from '#utils/array.js';
import { mapSeries } from '#utils/async.js';
import { toDate } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const API_KEYS_URL = '/api/v1/api-keys';
const SESSION_URL = '/api/v1/auth/me';
const SESSIONS_URL = '/api/v1/sessions';
const NOTIFICATIONS_URL = '/api/v1/notifications';

const NAME = 'Nightly import';
const UUID_V7 = 7;

// The flows only write the rows of their notifications: nothing listens on this port, and nothing has to.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

// A memory of checked keys that goes stale within a test: the next request asks the database again.
const SHORT_MEMORY = Object.freeze({ registryMemoryTtl: '0.1s' });
const STALE_MS = 300;

const KEY_ROWS_SQL = 'SELECT * FROM api_keys WHERE user_id = :userId ORDER BY id';
const KEY_SCOPES_SQL = 'SELECT scope FROM api_key_scopes WHERE api_key_id = :id ORDER BY scope';
const LAST_USED_SQL = 'SELECT last_used_at FROM api_keys WHERE id = :id';
const AGE_SQL = 'UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP(3) - INTERVAL 2 HOUR WHERE id = :id';
const RECORDS_SQL = `
  SELECT actor_id, api_key_id, action, entity_type, entity_id, meta, ip
  FROM audit_logs
  WHERE entity_id IN (:ids)
  ORDER BY id
`;
const NOTICES_SQL = 'SELECT channel, type, payload, dedup_key FROM notifications WHERE user_id = :userId ORDER BY channel';
const TELEGRAM_SQL = 'UPDATE users SET telegram_chat_id = :chatId, telegram_linked_at = CURRENT_TIMESTAMP(3) WHERE id = :id';
const DROP_SCOPE_SQL = 'DELETE FROM group_scopes WHERE group_id = :groupId AND scope = :scope';
const GROUP_IDS_SQL = 'SELECT id FROM groups WHERE id IN (:ids)';
const STATUS_SQL = 'SELECT status FROM users WHERE id = :id';
const LOCK_USERS_MARK = 'FROM users WHERE id IN';

// The rows a refused write of groups or of users would have changed.
const GROUP_STATE = Object.freeze([TABLE.GROUPS, TABLE.GROUP_SCOPES, TABLE.USER_GROUPS, TABLE.AUDIT_LOGS]);
const USER_STATE = Object.freeze([TABLE.USERS, TABLE.USER_GROUPS, TABLE.AUDIT_LOGS]);

// Reached by one key made before two creates race for the last place.
const RACE_CAP = 2;

const CHAT_ID = 777_000_123;

// The tables belong to the file, not to its first suite: a test that is run alone by its name needs them too.
if (!testDb.skip) {
  before(() => up());
}

function postKey(fastify, device, { name = NAME, scopes } = {}) {
  return send(fastify, device, { method: 'POST', url: API_KEYS_URL, payload: { name, scopes } });
}

// The key a create gave, as the integration sends it: { bearer } as a device of the routes helper.
async function createKey(fastify, device, options) {
  const response = await postKey(fastify, device, options);

  assert.equal(response.statusCode, 201, response.body);

  const { key, ...apiKey } = response.json().data;

  return { key, apiKey, bearer: toKeyBearer(key) };
}

function readKeyRows(fastify, userId) {
  return readAppRows(fastify, KEY_ROWS_SQL, { userId });
}

function readRecords(fastify, ids) {
  return readAppRows(fastify, RECORDS_SQL, { ids });
}

async function readLastUsed(fastify, id) {
  const [{ last_used_at: lastUsedAt }] = await readAppRows(fastify, LAST_USED_SQL, { id });

  return lastUsedAt;
}

function getUsers(fastify, device) {
  return send(fastify, device, { method: 'GET', url: USERS_URL });
}

function getGroups(fastify, device) {
  return send(fastify, device, { method: 'GET', url: GROUPS_URL });
}

async function createGroup(fastify, device, scopes) {
  const response = await send(fastify, device, { method: 'POST', url: GROUPS_URL, payload: { slug: `group-${uuidv7()}`, name: 'Made', scopes } });

  assert.equal(response.statusCode, 201, response.body);

  return response.json().data.id;
}

// A holder of full access with a key of groups:manage, and two groups the session of the holder has made: one within the
// key and one that grants more.
async function openKeyOfGroups(t) {
  const fastify = await openRouteApp(t, testDb);
  const owner = await signInAs(fastify, [SCOPE_ALL]);
  const key = await createKey(fastify, owner, { scopes: [SCOPE.GROUPS_MANAGE] });
  const [narrow, wide] = await mapSeries([[SCOPE.GROUPS_MANAGE], [SCOPE.USERS_MANAGE]], (scopes) => createGroup(fastify, owner, scopes));

  return {
    fastify,
    owner,
    key,
    narrow,
    wide,
  };
}

describe('API keys of a user', { skip: testRedis.skip || testDb.skip }, () => {
  test('a create answers 201 with the key, told once, which nobody may store; the row keeps its SHA-256 and the scopes sorted, and api_key.create is recorded by the user', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const response = await postKey(fastify, owner, { scopes: [SCOPE.USERS_READ, SCOPE.GROUPS_READ] });
    const { data } = response.json();
    const [row] = await readKeyRows(fastify, owner.userId);

    assert.equal(response.statusCode, 201, response.body);
    assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);
    assert.match(data.key, KEY_REGEXP);
    assert.deepEqual(response.json(), successBody(response, {
      id: row.id,
      name: NAME,
      scopes: [SCOPE.GROUPS_READ, SCOPE.USERS_READ],
      key: data.key,
      lastUsedAt: null,
      createdAt: row.created_at.toISOString(),
    }));
    assert.equal(row.key_hash, sha256(data.key));
    assert.equal(Object.values(row).some((value) => String(value).includes(data.key)), false);
    assert.equal(uuidVersion(row.id), UUID_V7);
    assert.deepEqual(await readAppRows(fastify, KEY_SCOPES_SQL, { id: row.id }), [{ scope: SCOPE.GROUPS_READ }, { scope: SCOPE.USERS_READ }]);
    assert.deepEqual(await readRecords(fastify, [row.id]), [{
      actor_id: owner.userId,
      api_key_id: null,
      action: AUDIT_ACTION.API_KEY_CREATE,
      entity_type: TABLE.API_KEYS,
      entity_id: row.id,
      meta: { name: NAME, scopes: [SCOPE.GROUPS_READ, SCOPE.USERS_READ] },
      ip: LOOPBACK,
    }]);
  });

  test('the list tells the keys of the user alone, the newest first, each with its scopes and never the key or its hash', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, other] = await mapSeries([[SCOPE_ALL], [SCOPE.USERS_READ]], (scopes) => signInAs(fastify, scopes));
    const first = await createKey(fastify, owner, { name: 'First', scopes: [SCOPE.USERS_READ] });
    const second = await createKey(fastify, owner, { name: 'Second', scopes: [SCOPE.GROUPS_MANAGE, SCOPE.USERS_MANAGE] });

    await createKey(fastify, other, { scopes: [SCOPE.USERS_READ] });

    const response = await send(fastify, owner, { method: 'GET', url: API_KEYS_URL });

    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);
    assert.deepEqual(response.json().data, [second.apiKey, first.apiKey]);
    assert.deepEqual(Object.keys(response.json().data[0]), ['id', 'name', 'scopes', 'lastUsedAt', 'createdAt']);
    assert.equal(response.body.includes(first.key) || response.body.includes(sha256(first.key)), false);
  });

  test('a scope the groups of the user do not grant is 403, the key above config.apiKey.maxPerUser is 409 API_KEY_LIMIT, and neither writes anything', async (t) => {
    const fastify = await openRouteApp(t, testDb, { apiKey: { maxPerUser: 2 } });
    const owner = await signInAs(fastify, [SCOPE.USERS_READ]);
    const beyond = await postKey(fastify, owner, { scopes: [SCOPE.USERS_READ, SCOPE.USERS_MANAGE] });

    assertForbidden(beyond);
    assert.deepEqual(await readKeyRows(fastify, owner.userId), []);

    await mapSeries([1, 2], () => createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] }));

    assertError(await postKey(fastify, owner, { scopes: [SCOPE.USERS_READ] }), 'API_KEY_LIMIT');
    assert.equal((await readKeyRows(fastify, owner.userId)).length, 2);
  });

  test('two creates at once for the last place below config.apiKey.maxPerUser meet at the lock of the user: one is 201, the other counts it and is 409 API_KEY_LIMIT', async (t) => {
    const keeper = await testDb.openKeeper(t);
    const fastify = await openRouteApp(t, testDb, { apiKey: { maxPerUser: RACE_CAP } });
    const owner = await signInAs(fastify, [SCOPE.USERS_READ]);

    await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    await keeper.holdRow(TABLE.USERS, owner.userId);

    const running = Promise.all([1, 2].map(() => postKey(fastify, owner, { scopes: [SCOPE.USERS_READ] })));

    t.after(() => Promise.allSettled([running]));

    const waiting = await Promise.race([waitForBlockedSessions(testDb, LOCK_USERS_MARK, 2), running]);

    assert.ok(waiting.every((id) => Number.isInteger(id)), 'The creates did not both wait for the row of the user');
    await keeper.release();

    const responses = await running;

    assert.deepEqual(readStatuses(responses).toSorted(), [201, 409]);
    assertError(responses.find((response) => response.statusCode !== 201), 'API_KEY_LIMIT');
    assert.equal((await readKeyRows(fastify, owner.userId)).length, RACE_CAP);
  });

  test('a body the schema refuses is 422: no scope, a wildcard, full access, a code given twice, an empty name', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const bodies = [
      { scopes: [] },
      { scopes: [SCOPE.USERS_ALL] },
      { scopes: [SCOPE_ALL] },
      { scopes: [SCOPE.USERS_READ, SCOPE.USERS_READ] },
      { name: '', scopes: [SCOPE.USERS_READ] },
    ];
    const responses = await mapSeries(bodies, (body) => postKey(fastify, owner, body));

    assert.deepEqual(responses.map((response) => response.statusCode), bodies.map(() => 422));
    assert.deepEqual(await readKeyRows(fastify, owner.userId), []);
  });

  test('a delete answers 204 and records api_key.revoke, after which this process refuses the key at once; a key of another user, an unknown one and the same one again are 404', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, other] = await mapSeries([[SCOPE_ALL], [SCOPE_ALL]], (scopes) => signInAs(fastify, scopes));
    const { apiKey, bearer } = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    const url = `${API_KEYS_URL}/${apiKey.id}`;

    assert.equal((await getUsers(fastify, { bearer })).statusCode, 200);
    assertNotFound(await send(fastify, other, { method: 'DELETE', url }));
    assertNotFound(await send(fastify, owner, { method: 'DELETE', url: `${API_KEYS_URL}/${uuidv7()}` }));

    assertNoContent(await send(fastify, owner, { method: 'DELETE', url }));
    assertChallenged(await getUsers(fastify, { bearer }));
    assertNotFound(await send(fastify, owner, { method: 'DELETE', url }));
    assert.deepEqual(await readKeyRows(fastify, owner.userId), []);
    assert.deepEqual((await readRecords(fastify, [apiKey.id])).map((record) => [record.action, record.actor_id, record.meta]), [
      [AUDIT_ACTION.API_KEY_CREATE, owner.userId, { name: NAME, scopes: [SCOPE.USERS_READ] }],
      [AUDIT_ACTION.API_KEY_REVOKE, owner.userId, { name: NAME }],
    ]);
  });

  test('the user hears of a new key in the inbox, by email and in Telegram, each with its name and its scopes', async (t) => {
    const fastify = await openRouteApp(t, testDb, { env: { ...SMTP_ENV, ...TELEGRAM_BOT_ENV } });
    const userId = await insertUser(fastify, { email: `anna-${uuidv7()}@example.com`, emailVerifiedAt: new Date() });

    await readAppRows(fastify, TELEGRAM_SQL, { id: userId, chatId: CHAT_ID });
    await grantActorScopes(fastify, userId, [SCOPE.USERS_READ]);

    const owner = await signIn(fastify, { userId });
    const { apiKey } = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    const payload = { name: NAME, scopes: [SCOPE.USERS_READ], createdAt: apiKey.createdAt };

    assert.deepEqual(await readAppRows(fastify, NOTICES_SQL, { userId }), [NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.TELEGRAM, NOTIFICATION_CHANNEL.WEB].map((channel) => ({
      channel,
      type: NOTIFICATION_TYPE.USER_API_KEY_CREATED,
      payload,
      dedup_key: `api-key-created:${apiKey.id}:${channel}`,
    })));
  });
});

describe('a request by an API key', { skip: testRedis.skip || testDb.skip }, () => {
  test('acts on a route that takes a key by the scopes of the key the user holds, and nobody may store its answer', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    const other = await createUser(fastify);
    const [users, groups, change] = await Promise.all([
      getUsers(fastify, key),
      getGroups(fastify, key),
      send(fastify, key, { method: 'PATCH', url: `${USERS_URL}/${other}`, payload: { firstName: 'Anna' } }),
    ]);

    assert.equal(users.statusCode, 200, users.body);
    assert.equal(users.headers[HEADER.CACHE_CONTROL], NO_STORE);
    assertForbidden(groups);
    assertForbidden(change);
  });

  test('is the 401 of a token nobody can use on every route that takes none: the account, the session, the sessions, the keys themselves, the notifications', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ, SCOPE.USERS_MANAGE, SCOPE.GROUPS_MANAGE] });
    const requests = [
      { method: 'GET', url: ME_URL },
      { method: 'DELETE', url: ME_URL },
      { method: 'GET', url: SESSION_URL },
      { method: 'POST', url: '/api/v1/auth/logout' },
      { method: 'GET', url: SESSIONS_URL },
      { method: 'DELETE', url: `${SESSIONS_URL}?scope=all` },
      { method: 'GET', url: API_KEYS_URL },
      { method: 'POST', url: API_KEYS_URL, payload: { name: NAME, scopes: [SCOPE.USERS_READ] } },
      { method: 'DELETE', url: `${API_KEYS_URL}/${key.apiKey.id}` },
      { method: 'GET', url: NOTIFICATIONS_URL },
    ];
    const responses = await mapSeries(requests, (request) => send(fastify, key, request));

    responses.forEach((response) => assertChallenged(response));
    assert.equal((await readKeyRows(fastify, owner.userId)).length, 1);
    assert.equal((await getUsers(fastify, key)).statusCode, 200);
  });

  test('loses what its user loses at the next check of the key: a demoted user narrows the key within registryMemoryTtl', async (t) => {
    const fastify = await openRouteApp(t, testDb, { auth: SHORT_MEMORY });
    const owner = await signInAs(fastify, [SCOPE.USERS_READ, SCOPE.GROUPS_READ]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ, SCOPE.GROUPS_READ] });

    assert.equal((await getGroups(fastify, key)).statusCode, 200);

    await readAppRows(fastify, DROP_SCOPE_SQL, { groupId: owner.groupId, scope: SCOPE.GROUPS_READ });
    await waitFor(async () => (await getGroups(fastify, key)).statusCode === 403, 'the key to lose groups:read');

    assert.equal((await getUsers(fastify, key)).statusCode, 200);
  });

  test('is the 401 of a token nobody can use at the next check of the key once its user is blocked outside the API: by the status of the user, the row of the key still there', async (t) => {
    const fastify = await openRouteApp(t, testDb, { auth: SHORT_MEMORY });
    const owner = await signInAs(fastify, [SCOPE.USERS_READ]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });

    assert.equal((await getUsers(fastify, key)).statusCode, 200);

    await blockByHand(fastify, owner.userId);
    await waitFor(async () => (await getUsers(fastify, key)).statusCode === 401, 'the key to be refused');

    assertChallenged(await getUsers(fastify, key));
    assert.deepEqual((await readKeyRows(fastify, owner.userId)).map((row) => row.id), [key.apiKey.id]);
  });

  test('writes last_used_at at its first use and not again within config.apiKey.touchInterval, however often the key is checked, and again once the last use is older', async (t) => {
    const fastify = await openRouteApp(t, testDb, { auth: SHORT_MEMORY });
    const owner = await signInAs(fastify, [SCOPE.USERS_READ]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    const { id } = key.apiKey;

    assert.equal(await readLastUsed(fastify, id), null);
    assert.equal((await getUsers(fastify, key)).statusCode, 200);

    const first = await readLastUsed(fastify, id);

    assert.ok(first instanceof Date);

    await sleep(STALE_MS);
    assert.equal((await getUsers(fastify, key)).statusCode, 200);
    assert.deepEqual(await readLastUsed(fastify, id), first);

    await readAppRows(fastify, AGE_SQL, { id });

    const aged = await readLastUsed(fastify, id);

    await sleep(STALE_MS);
    assert.equal((await getUsers(fastify, key)).statusCode, 200);
    assert.ok((await readLastUsed(fastify, id)) > aged);

    const listed = await send(fastify, owner, { method: 'GET', url: API_KEYS_URL });

    assert.deepEqual(toDate(listed.json().data[0].lastUsedAt), await readLastUsed(fastify, id));
  });

  test('is counted by the limiter under the key once this process has checked it, and under the address before', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE.USERS_READ]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_READ] });
    const client = `198.51.100.${(Date.now() % 200) + 1}`;
    const headers = { ...key.bearer, [HEADER.X_FORWARDED_FOR]: client };
    const prefix = `${testRedis.keyPrefix}rate-limit:`;
    const responses = await mapSeries([1, 2, 3], () => fastify.inject({ method: 'GET', url: USERS_URL, headers }));

    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 200]);
    assert.deepEqual(await Promise.all([`ip:${client}`, `api-key:${key.apiKey.id}`].map((bucket) => testRedis.admin.get(`${prefix}${bucket}`))), ['1', '2']);
  });
});

describe('the API keys of a user a manager acts on', { skip: testRedis.skip || testDb.skip }, () => {
  test('are deleted by a block, each with an api_key.revoke of the manager, refused at once in this process, and an unblock brings none back', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const manager = await signInAs(fastify, [SCOPE.USERS_READ, SCOPE.USERS_MANAGE]);
    const target = await signInAs(fastify, [SCOPE.USERS_READ]);
    const [used, unused] = await mapSeries([1, 2], () => createKey(fastify, target, { scopes: [SCOPE.USERS_READ] }));
    const blockUrl = `${USERS_URL}/${target.userId}/block`;

    assert.equal((await getUsers(fastify, used)).statusCode, 200);
    assert.equal((await send(fastify, manager, { method: 'POST', url: blockUrl })).statusCode, 200);

    assertChallenged(await getUsers(fastify, used));
    assert.deepEqual(await readKeyRows(fastify, target.userId), []);
    assert.deepEqual(
      sortBy((await readRecords(fastify, [used.apiKey.id, unused.apiKey.id])).filter((record) => record.action === AUDIT_ACTION.API_KEY_REVOKE), 'entity_id'),
      sortBy([used, unused], (device) => device.apiKey.id).map(({ apiKey }) => ({
        actor_id: manager.userId,
        api_key_id: null,
        action: AUDIT_ACTION.API_KEY_REVOKE,
        entity_type: TABLE.API_KEYS,
        entity_id: apiKey.id,
        meta: { name: NAME },
        ip: LOOPBACK,
      })),
    );

    assert.equal((await send(fastify, manager, { method: 'POST', url: `${USERS_URL}/${target.userId}/unblock` })).statusCode, 200);
    assert.deepEqual(await readKeyRows(fastify, target.userId), []);
    assertChallenged(await getUsers(fastify, unused));
  });

  test('go with a deleted user through the foreign key, their scopes with them', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const manager = await signInAs(fastify, [SCOPE.USERS_READ, SCOPE.USERS_MANAGE]);
    const target = await signInAs(fastify, [SCOPE.USERS_READ]);
    const { apiKey } = await createKey(fastify, target, { scopes: [SCOPE.USERS_READ] });

    assertNoContent(await send(fastify, manager, { method: 'DELETE', url: `${USERS_URL}/${target.userId}` }));
    assert.deepEqual(await readKeyRows(fastify, target.userId), []);
    assert.deepEqual(await readAppRows(fastify, KEY_SCOPES_SQL, { id: apiKey.id }), []);
  });
});

describe('an API key never acts beyond its scopes', { skip: testRedis.skip || testDb.skip }, () => {
  test('a key of groups:manage of a holder of full access makes no group that grants more than the key, nor one of full access, and makes one within it, recorded with the key', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.GROUPS_MANAGE] });

    function postGroup(body) {
      return send(fastify, key, { method: 'POST', url: GROUPS_URL, payload: { slug: `group-${uuidv7()}`, name: 'Keyed', ...body } });
    }

    const refused = await mapSeries([{ scopes: [SCOPE.USERS_MANAGE] }, { scopes: [SCOPE.GROUPS_ALL] }, { isSuperadmin: true }], (body) => postGroup(body));
    const made = await postGroup({ scopes: [SCOPE.GROUPS_MANAGE] });

    refused.forEach((response) => assertForbidden(response));
    assert.equal(made.statusCode, 201, made.body);

    const [record] = await readRecords(fastify, [made.json().data.id]);

    assert.deepEqual([record.action, record.actor_id, record.api_key_id], [AUDIT_ACTION.GROUP_CREATE, owner.userId, key.apiKey.id]);
  });

  test('a key of groups:manage gives no member a group that grants more than the key, and gives one a group within it', async (t) => {
    const {
      fastify, key, narrow, wide,
    } = await openKeyOfGroups(t);
    const member = await createUser(fastify);

    assertForbidden(await send(fastify, key, { method: 'PUT', url: `${GROUPS_URL}/${wide}/members/${member}` }));
    assertNoContent(await send(fastify, key, { method: 'PUT', url: `${GROUPS_URL}/${narrow}/members/${member}` }));
    assert.deepEqual(await readAppRows(fastify, 'SELECT group_id FROM user_groups WHERE user_id = :member', { member }), [{ group_id: narrow }]);
  });

  test('a key of groups:manage of a holder of full access changes no group into one of full access or one that grants more than the key, nor a group that grants more, and writes nothing; a change within it is recorded with the key', async (t) => {
    const {
      fastify, owner, key, narrow, wide,
    } = await openKeyOfGroups(t);
    const stateBefore = await readState(fastify, GROUP_STATE);
    const refused = await mapSeries([
      [narrow, { isSuperadmin: true }],
      [narrow, { scopes: [SCOPE.GROUPS_MANAGE, SCOPE.USERS_MANAGE] }],
      [wide, { scopes: [SCOPE.GROUPS_MANAGE] }],
    ], ([id, payload]) => send(fastify, key, { method: 'PATCH', url: `${GROUPS_URL}/${id}`, payload }));

    assert.deepEqual(readStatuses(refused), [403, 403, 403]);
    refused.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readState(fastify, GROUP_STATE), stateBefore);

    const renamed = await send(fastify, key, { method: 'PATCH', url: `${GROUPS_URL}/${narrow}`, payload: { name: 'Renamed' } });
    const record = (await readRecords(fastify, [narrow])).find((row) => row.action === AUDIT_ACTION.GROUP_UPDATE);

    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual([record.actor_id, record.api_key_id], [owner.userId, key.apiKey.id]);
  });

  test('a key of groups:manage of a holder of full access takes no member out of a group that grants more than the key, nor deletes it, and writes nothing; it deletes a group within it', async (t) => {
    const {
      fastify, owner, key, narrow, wide,
    } = await openKeyOfGroups(t);
    const member = await createUser(fastify);

    assertNoContent(await send(fastify, owner, { method: 'PUT', url: `${GROUPS_URL}/${wide}/members/${member}` }));

    const stateBefore = await readState(fastify, GROUP_STATE);
    const refused = await mapSeries([`${GROUPS_URL}/${wide}/members/${member}`, `${GROUPS_URL}/${wide}`], (url) => send(fastify, key, { method: 'DELETE', url }));

    assert.deepEqual(readStatuses(refused), [403, 403]);
    refused.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readState(fastify, GROUP_STATE), stateBefore);

    assertNoContent(await send(fastify, key, { method: 'DELETE', url: `${GROUPS_URL}/${narrow}` }));
    assert.deepEqual(await readAppRows(fastify, GROUP_IDS_SQL, { ids: [narrow, wide] }), [{ id: wide }]);
  });

  test('a key of users:manage of a holder of full access blocks no holder of full access, and blocks one who holds no more than the key, recorded with the key', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_MANAGE] });
    const [admin, plain] = await mapSeries([[SCOPE_ALL], []], async (scopes) => {
      const userId = await createUser(fastify);

      await grantActorScopes(fastify, userId, scopes);

      return userId;
    });

    assertForbidden(await send(fastify, key, { method: 'POST', url: `${USERS_URL}/${admin}/block` }));
    assert.equal((await send(fastify, key, { method: 'POST', url: `${USERS_URL}/${plain}/block` })).statusCode, 200);

    const [record] = await readRecords(fastify, [plain]);

    assert.deepEqual([record.action, record.actor_id, record.api_key_id], [AUDIT_ACTION.USER_BLOCK, owner.userId, key.apiKey.id]);
  });

  test('a key of users:manage of a holder of full access changes, deletes and unblocks no holder of full access and writes nothing, and changes a user who holds no more than the key', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_MANAGE] });
    const admin = await insertUser(fastify, { email: `admin-${uuidv7()}@example.com`, emailVerifiedAt: new Date() });
    const plain = await createUser(fastify);

    await grantActorScopes(fastify, admin, [SCOPE_ALL]);

    const stateBefore = await readState(fastify, USER_STATE);
    const refused = await mapSeries([
      patchUserRequest(admin, { email: `anna-${uuidv7()}@example.com` }),
      deleteUserRequest(admin),
    ], (request) => send(fastify, key, request));

    assert.deepEqual(readStatuses(refused), [403, 403]);
    refused.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readState(fastify, USER_STATE), stateBefore);
    assert.equal((await send(fastify, owner, blockRequest(admin))).statusCode, 200);

    const blocked = await readState(fastify, USER_STATE);

    assertForbidden(await send(fastify, key, unblockRequest(admin)));
    assert.deepEqual(await readState(fastify, USER_STATE), blocked);
    assert.deepEqual(await readAppRows(fastify, STATUS_SQL, { id: admin }), [{ status: USER_STATUS.BLOCKED }]);
    assert.equal((await send(fastify, key, patchUserRequest(plain, { firstName: 'Anna' }))).statusCode, 200);
  });

  test('a key acts on no account of its own user: a change of the user by the routes of the others is 403', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signInAs(fastify, [SCOPE_ALL]);
    const key = await createKey(fastify, owner, { scopes: [SCOPE.USERS_MANAGE, SCOPE.GROUPS_MANAGE] });

    assertForbidden(await send(fastify, key, { method: 'POST', url: `${USERS_URL}/${owner.userId}/block` }));
    assertForbidden(await send(fastify, key, { method: 'PUT', url: `${GROUPS_URL}/${owner.groupId}/members/${owner.userId}` }));
  });
});
