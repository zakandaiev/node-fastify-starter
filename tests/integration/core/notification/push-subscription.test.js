import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import {
  deleteEndedPushSubscriptions,
  deletePushSubscription,
  deleteSessionPushSubscription,
  findLivePushSubscriptions,
  PUSH_TOKEN_MAX_LENGTH,
  savePushSubscription,
} from '#core/notification/push-subscription.js';
import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { JOB } from '#enums/job.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createTestDb, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { appErrorOf, REFUSAL, typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createWebPushSubscriber } from '#root/tests/helper/push.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, parseStrictUtc } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const { FCM, WEBPUSH } = NOTIFICATION_PROVIDER;

// A provider no config of these tests turns on: its devices are read only when a caller names it.
const OTHER_PROVIDER = 'webpush';

const HOUR_MS = convertStringToMs('1h');
const FAR_AWAY = parseStrictUtc('2099-01-01T00:00:00.000Z');

// Registration tokens of the shape FCM gives, each a device of its own.
const TOKEN = 'fcm-device-a:APA91bH_registration-token-of-device-a';
const OTHER_TOKEN = 'fcm-device-b:APA91bH_registration-token-of-device-b';

const LIMIT = 1000;
const SLOT = new Date('2026-12-05T10:00:00.000Z');

const INSERT_USER_SQL = 'INSERT INTO users (id, status) VALUES (:id, :status)';
const INSERT_SESSION_SQL = `
  INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, revoked_at)
  VALUES (:id, :userId, :hash, :expiresAt, :revokedAt)
`;
const INSERT_DEVICE_SQL = `
  INSERT INTO push_subscriptions (id, user_id, session_id, provider, token, token_hash, created_at)
  VALUES (:id, :userId, :sessionId, :provider, :token, SHA2(:token, 256), :createdAt)
`;
const DEVICES_SQL = 'SELECT id, user_id, session_id, provider, token, token_hash FROM push_subscriptions ORDER BY id';
const KEYED_DEVICES_SQL = 'SELECT id, session_id, provider, token, p256dh, auth, vapid_key_hash FROM push_subscriptions ORDER BY id';

// A subscription of Web Push: the endpoint of a browser for its token, and the keys of RFC 8291, Appendix A.
const WEB_PUSH_ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABmExampleEndpointOfABrowser';
const WEB_PUSH_KEYS = Object.freeze({
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  vapidKeyHash: sha256('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'),
});
const BROWSER_KEYS = Object.freeze(pick(WEB_PUSH_KEYS, ['p256dh', 'auth']));
const INSERT_WEB_PUSH_DEVICE_SQL = `
  INSERT INTO push_subscriptions (id, user_id, session_id, provider, token, token_hash, p256dh, auth, vapid_key_hash)
  VALUES (:id, :userId, :sessionId, :provider, :token, SHA2(:token, 256), :p256dh, :auth, :vapidKeyHash)
`;

// The statement a registration waits in while another transaction holds the session it refers to.
const INSERT_MARK = 'INSERT INTO push_subscriptions';
const RACE_MESSAGE = 'A push subscription is saved again: another registration has written the same token first';

const LEVEL_REFUSAL = /cannot change the level of the transaction it is nested in/;
const SAVE_REFUSAL = 'savePushSubscription({ userId, sessionId, provider, token, keys, vapidKeyHash }) requires a provider of the push channel and the token the device got from it, up to 4096 characters';
const KEYS_REFUSAL = 'savePushSubscription({ userId, sessionId, provider, token, keys, vapidKeyHash }) requires for Web Push the keys of the subscription, p256dh and auth in base64url, and the hash of the key of the app it was made for, SHA-256 in lower-case hex; for another provider neither';
const FIND_REFUSAL = 'findLivePushSubscriptions(userId, providerIds) requires the list of the ids of the push providers that are on';
const HASH_REFUSAL = 'deletePushSubscription({ id, tokenHash }) requires the hash of the token as the send read it: SHA-256 in lower-case hex';
const LIMIT_REFUSAL = 'deleteEndedPushSubscriptions({ limit }) requires limit to be a positive integer';

const UPPER_CASE_ID = uuidv7().toUpperCase();
const WRONG_IDS = Object.freeze([undefined, null, '', 'user-1', 42, UPPER_CASE_ID]);

if (!testDb.skip) {
  before(() => up());

  beforeEach(() => testDb.readRows('DELETE FROM users'));
}

// The moments are counted from the clock of the database, as every statement on sessions judges them.
async function readDbNowMs() {
  return (await testDb.run(() => now())).getTime();
}

async function insertUser(status = USER_STATUS.ACTIVE) {
  const id = uuidv7();

  await testDb.readRows(INSERT_USER_SQL, { id, status });

  return id;
}

async function insertSession(userId, { expiresAt = FAR_AWAY, revokedAt = null } = {}) {
  const id = uuidv7();

  await testDb.readRows(INSERT_SESSION_SQL, {
    id,
    userId,
    hash: sha256(id),
    expiresAt,
    revokedAt,
  });

  return id;
}

// A device written as it is, with the moment of its registration: a test of the order needs both.
async function insertDevice(userId, sessionId, {
  id = uuidv7(),
  provider = FCM,
  token = uuidv7(),
  createdAt = new Date(),
} = {}) {
  await testDb.readRows(INSERT_DEVICE_SQL, {
    id,
    userId,
    sessionId,
    provider,
    token,
    createdAt,
  });

  return id;
}

function save(userId, sessionId, token = TOKEN, pool = testDb) {
  return pool.run(() => savePushSubscription({
    userId,
    sessionId,
    provider: FCM,
    token,
  }));
}

function saveWebPush(userId, sessionId, fields = {}) {
  return testDb.run(() => savePushSubscription({
    userId,
    sessionId,
    provider: WEBPUSH,
    token: WEB_PUSH_ENDPOINT,
    keys: BROWSER_KEYS,
    vapidKeyHash: WEB_PUSH_KEYS.vapidKeyHash,
    ...fields,
  }));
}

function readKeyedDevices() {
  return testDb.readRows(KEYED_DEVICES_SQL);
}

function toKeyedDevice({ id, sessionId }) {
  return {
    id,
    session_id: sessionId,
    provider: WEBPUSH,
    token: WEB_PUSH_ENDPOINT,
    p256dh: WEB_PUSH_KEYS.p256dh,
    auth: WEB_PUSH_KEYS.auth,
    vapid_key_hash: WEB_PUSH_KEYS.vapidKeyHash,
  };
}

function find(userId, providerIds = [FCM]) {
  return testDb.run(() => findLivePushSubscriptions(userId, providerIds));
}

function readDevices() {
  return testDb.readRows(DEVICES_SQL);
}

function toDevice({
  id,
  userId,
  sessionId,
  token,
}) {
  return {
    id,
    user_id: userId,
    session_id: sessionId,
    provider: FCM,
    token,
    token_hash: sha256(token),
  };
}

function cleanUp(limit = LIMIT) {
  return testDb.run(() => deleteEndedPushSubscriptions({ limit }));
}

// A live session, one revoked and still before its end, one that has expired, and one both revoked and expired.
async function insertSessionsOfEveryState(userId) {
  const nowMs = await readDbNowMs();
  const ago = new Date(nowMs - HOUR_MS);

  return {
    live: await insertSession(userId),
    revoked: await insertSession(userId, { revokedAt: ago }),
    expired: await insertSession(userId, { expiresAt: ago }),
    revokedAndExpired: await insertSession(userId, { expiresAt: ago, revokedAt: new Date(nowMs - 2 * HOUR_MS) }),
  };
}

describe('findLivePushSubscriptions', { skip: testDb.skip }, () => {
  test('gives the devices of the live sessions of the user, the oldest registration first and by the id at a tie: none of a revoked or an expired session, and none of another user', async () => {
    const [userId, other] = await mapSeries([1, 2], () => insertUser());
    const sessions = await insertSessionsOfEveryState(userId);
    const second = await insertSession(userId);
    const otherSession = await insertSession(other);
    const nowMs = await readDbNowMs();
    const [earlier, later] = [new Date(nowMs - HOUR_MS), new Date(nowMs)];
    const [smallerId, greaterId] = [uuidv7(), uuidv7()].toSorted();

    await insertDevice(userId, sessions.live, { id: greaterId, token: TOKEN, createdAt: later });
    await insertDevice(userId, second, { id: smallerId, token: OTHER_TOKEN, createdAt: later });

    const oldest = await insertDevice(userId, await insertSession(userId), { createdAt: earlier });

    await mapSeries([sessions.revoked, sessions.expired, sessions.revokedAndExpired], (sessionId) => insertDevice(userId, sessionId));
    await insertDevice(other, otherSession);

    const devices = await find(userId);

    assert.deepEqual(devices.map((device) => device.id), [oldest, smallerId, greaterId]);
    assert.deepEqual(devices[2], {
      id: greaterId,
      provider: FCM,
      token: TOKEN,
      tokenHash: sha256(TOKEN),
      p256dh: null,
      auth: null,
      vapidKeyHash: null,
    });
  });

  test('gives a device of Web Push with the keys of its subscription and the hash of the key of the app it was made for', async () => {
    const userId = await insertUser();
    const id = uuidv7();

    await testDb.readRows(INSERT_WEB_PUSH_DEVICE_SQL, {
      id,
      userId,
      sessionId: await insertSession(userId),
      provider: OTHER_PROVIDER,
      token: WEB_PUSH_ENDPOINT,
      ...WEB_PUSH_KEYS,
    });

    assert.deepEqual(await find(userId, [OTHER_PROVIDER]), [{
      id,
      provider: OTHER_PROVIDER,
      token: WEB_PUSH_ENDPOINT,
      tokenHash: sha256(WEB_PUSH_ENDPOINT),
      ...WEB_PUSH_KEYS,
    }]);
  });

  test('gives the devices of the providers it is given alone, and none for an empty list, without a statement', async () => {
    const userId = await insertUser();
    const fcmDevice = await insertDevice(userId, await insertSession(userId));
    const otherDevice = await insertDevice(userId, await insertSession(userId), { provider: OTHER_PROVIDER });

    assert.deepEqual((await find(userId)).map((device) => device.id), [fcmDevice]);
    assert.deepEqual((await find(userId, [OTHER_PROVIDER])).map((device) => device.id), [otherDevice]);
    assert.deepEqual((await find(userId, [FCM, OTHER_PROVIDER])).map((device) => device.id).toSorted(), [fcmDevice, otherDevice].toSorted());
    assert.deepEqual(await find(userId, []), []);
  });

  test('stops giving a device once its session is revoked, and gives none of a user who has none', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);

    await save(userId, sessionId);
    assert.equal((await find(userId)).length, 1);

    await testDb.readRows('UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = :sessionId', { sessionId });

    assert.deepEqual(await find(userId), []);
    assert.deepEqual(await find(await insertUser()), []);
  });

  test('refuses a user that is no UUID and providers that are no list of ids', async () => {
    await mapSeries(WRONG_IDS, (userId) => assert.rejects(find(userId), typeErrorOf(/^findLivePushSubscriptions\(userId, providerIds\) requires the UUID of a user$/)));
    await mapSeries([undefined, null, FCM, [''], [42], [FCM, null]], (providerIds) => assert.rejects(
      testDb.run(() => findLivePushSubscriptions(uuidv7(), providerIds)),
      typeErrorOf(FIND_REFUSAL),
    ));
  });
});

describe('savePushSubscription', { skip: testDb.skip }, () => {
  test('registers the device of a session with its provider, its token and the hash of the token, and gives its id; another token of the same session replaces the first under the same id', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);
    const id = await save(userId, sessionId);

    assert.deepEqual(await readDevices(), [toDevice({
      id,
      userId,
      sessionId,
      token: TOKEN,
    })]);
    assert.equal(await save(userId, sessionId, OTHER_TOKEN), id);
    assert.equal(await save(userId, sessionId, OTHER_TOKEN), id);
    assert.deepEqual(await readDevices(), [toDevice({
      id,
      userId,
      sessionId,
      token: OTHER_TOKEN,
    })]);
  });

  test('takes a token as long as the column, and refuses a longer one, an empty one, an unknown provider and ids that are no UUIDs, writing nothing', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);
    const longest = 'a'.repeat(PUSH_TOKEN_MAX_LENGTH);

    function saveWith(fields) {
      return testDb.run(() => savePushSubscription({
        userId,
        sessionId,
        provider: FCM,
        token: TOKEN,
        ...fields,
      }));
    }

    await mapSeries([`${longest}a`, '', null, 42], (token) => assert.rejects(saveWith({ token }), typeErrorOf(SAVE_REFUSAL)));
    await mapSeries(['apns', NOTIFICATION_PROVIDER.TWILIO, 'FCM', null], (provider) => assert.rejects(saveWith({ provider }), typeErrorOf(SAVE_REFUSAL)));
    await mapSeries(WRONG_IDS, (wrong) => assert.rejects(saveWith({ userId: wrong }), typeErrorOf(/requires the UUID of a user$/)));
    await mapSeries(WRONG_IDS, (wrong) => assert.rejects(saveWith({ sessionId: wrong }), typeErrorOf(/requires the UUID of a session$/)));
    await assert.rejects(testDb.run(() => savePushSubscription()), typeErrorOf(/requires the UUID of a user$/));
    assert.deepEqual(await readDevices(), []);

    const id = await saveWith({ token: longest });

    assert.deepEqual(await readDevices(), [toDevice({
      id,
      userId,
      sessionId,
      token: longest,
    })]);
  });

  test('moves a token registered under another session to this one, of the same user or of another: the device leaves the session it was under, which keeps no device', async () => {
    const [userId, other] = await mapSeries([1, 2], () => insertUser());
    const [first, second] = await mapSeries([1, 2], () => insertSession(userId));
    const otherSession = await insertSession(other);
    const firstId = await save(userId, first);
    const secondId = await save(userId, second);

    assert.notEqual(secondId, firstId);
    assert.deepEqual(await readDevices(), [toDevice({
      id: secondId,
      userId,
      sessionId: second,
      token: TOKEN,
    })]);

    const otherId = await save(other, otherSession);

    assert.deepEqual(await readDevices(), [toDevice({
      id: otherId,
      userId: other,
      sessionId: otherSession,
      token: TOKEN,
    })]);
    assert.deepEqual(await find(userId), []);
  });

  test('replaces the token of a session with one another session held, which leaves that session without a device', async () => {
    const [userId, other] = await mapSeries([1, 2], () => insertUser());
    const sessionId = await insertSession(userId);
    const otherSession = await insertSession(other);
    const id = await save(userId, sessionId, TOKEN);

    await save(other, otherSession, OTHER_TOKEN);

    assert.equal(await save(userId, sessionId, OTHER_TOKEN), id);
    assert.deepEqual(await readDevices(), [toDevice({
      id,
      userId,
      sessionId,
      token: OTHER_TOKEN,
    })]);
  });

  test('registers a subscription of Web Push with the keys of its browser and the hash of the key of the app it was made for, and an FCM token of the same session later takes its place under the same id without them', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);
    const id = await saveWebPush(userId, sessionId);
    const registered = await readKeyedDevices();

    assert.equal(await save(userId, sessionId), id);
    assert.deepEqual([registered, await readKeyedDevices()], [
      [toKeyedDevice({ id, sessionId })],
      [{
        id,
        session_id: sessionId,
        provider: FCM,
        token: TOKEN,
        p256dh: null,
        auth: null,
        vapid_key_hash: null,
      }],
    ]);
  });

  test('moves an endpoint of Web Push to another session, of the same user or of another, only with the auth secret it was made with: with another one it is 409 CONTACT_TAKEN, and every session keeps the device it had', async () => {
    const [userId, other] = await mapSeries([1, 2], () => insertUser());
    const [first, second] = await mapSeries([1, 2], () => insertSession(userId));
    const otherSession = await insertSession(other);
    const otherId = await save(other, otherSession, OTHER_TOKEN);
    const firstId = await saveWebPush(userId, first);
    const registered = await readKeyedDevices();
    const stranger = createWebPushSubscriber();

    await mapSeries([[userId, second], [other, otherSession]], ([holderId, sessionId]) => assert.rejects(
      saveWebPush(holderId, sessionId, { keys: { p256dh: WEB_PUSH_KEYS.p256dh, auth: stranger.auth } }),
      appErrorOf(REFUSAL.CONTACT_TAKEN),
    ));
    assert.deepEqual(await readKeyedDevices(), registered);
    assert.deepEqual(registered.map((device) => device.id).toSorted(), [firstId, otherId].toSorted());

    const secondId = await saveWebPush(userId, second, { keys: { p256dh: stranger.p256dh, auth: WEB_PUSH_KEYS.auth } });

    assert.deepEqual((await readKeyedDevices()).map((device) => [device.id, device.session_id, device.p256dh]).toSorted(), [
      [otherId, otherSession, null],
      [secondId, second, stranger.p256dh],
    ].toSorted());

    assert.equal(await saveWebPush(other, otherSession), otherId);
    assert.deepEqual(await readKeyedDevices(), [toKeyedDevice({ id: otherId, sessionId: otherSession })]);
  });

  test('refuses keys or a hash of a key for FCM, and a subscription of Web Push without its keys, with keys that are not valid or with a hash that is no SHA-256 in lower-case hex, writing nothing', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);
    const keys = BROWSER_KEYS;
    const { vapidKeyHash } = WEB_PUSH_KEYS;

    await mapSeries([{ keys }, { vapidKeyHash }, { keys, vapidKeyHash }], (fields) => assert.rejects(
      testDb.run(() => savePushSubscription({
        userId,
        sessionId,
        provider: FCM,
        token: TOKEN,
        ...fields,
      })),
      typeErrorOf(KEYS_REFUSAL),
    ));
    await mapSeries([
      { keys: null },
      { keys: { auth: keys.auth } },
      { keys: { p256dh: keys.p256dh } },
      { keys: { p256dh: keys.auth, auth: keys.auth } },
      { keys: { p256dh: keys.p256dh, auth: keys.p256dh } },
      { vapidKeyHash: null },
      { vapidKeyHash: vapidKeyHash.toUpperCase() },
      { vapidKeyHash: vapidKeyHash.slice(1) },
      { vapidKeyHash: WEB_PUSH_KEYS.p256dh },
    ], (fields) => assert.rejects(saveWebPush(userId, sessionId, fields), typeErrorOf(KEYS_REFUSAL)));
    assert.deepEqual(await readDevices(), []);
  });

  test('refuses a user who is blocked with 403 and one who is there no more with 401, and writes nothing', async () => {
    const blocked = await insertUser(USER_STATUS.BLOCKED);
    const blockedSession = await insertSession(blocked);
    const gone = await insertUser();
    const goneSession = await insertSession(gone);

    await testDb.readRows('DELETE FROM users WHERE id = :gone', { gone });

    await assert.rejects(save(blocked, blockedSession), appErrorOf(REFUSAL.FORBIDDEN));
    await assert.rejects(save(gone, goneSession), appErrorOf(REFUSAL.UNAUTHENTICATED));
    assert.deepEqual(await readDevices(), []);
  });

  test('of two registrations of one token at once under sessions of two users, the one that writes second is refused by the hash of the token, runs once more and takes the device; a warning tells of the second run', async (t) => {
    const keeper = await testDb.openKeeper(t);
    const sink = createLogSink();
    const pool = testDb.open({ logger: { level: 'warn', stream: sink.stream } }, t);
    const [first, second] = await mapSeries([1, 2], () => insertUser());
    const [firstSession, secondSession] = await mapSeries([first, second], (userId) => insertSession(userId));

    // The insert of the second waits for the session it refers to: the first writes the token meanwhile.
    await keeper.holdRow('sessions', secondSession);

    const held = save(second, secondSession, TOKEN, pool);

    await waitForBlockedSessions(testDb, INSERT_MARK, 1);
    await save(first, firstSession, TOKEN, pool);
    await keeper.release();

    const id = await held;

    assert.deepEqual(await readDevices(), [toDevice({
      id,
      userId: second,
      sessionId: secondSession,
      token: TOKEN,
    })]);
    assert.deepEqual(findLogLines(sink, RACE_MESSAGE).map((line) => line.level), [LOG_LEVEL.WARN]);
  });

  test('is refused by a transaction of another level around it, the default one too', async () => {
    const userId = await insertUser();
    const sessionId = await insertSession(userId);

    await mapSeries([undefined, ISOLATION_LEVEL.REPEATABLE_READ, ISOLATION_LEVEL.SERIALIZABLE], (isolation) => assert.rejects(
      testDb.run(() => withTransaction(() => savePushSubscription({
        userId,
        sessionId,
        provider: FCM,
        token: TOKEN,
      }), { isolation })),
      { name: 'TypeError', message: LEVEL_REFUSAL },
    ));
    assert.deepEqual(await readDevices(), []);
  });
});

describe('deletePushSubscription', { skip: testDb.skip }, () => {
  test('deletes a device as a send read it, once: not when it has registered again since with another token, nor when its token has moved to another session', async () => {
    const userId = await insertUser();
    const [sessionId, nextSession] = await mapSeries([1, 2], () => insertSession(userId));

    await save(userId, sessionId, TOKEN);

    const [read] = await find(userId);

    await save(userId, sessionId, OTHER_TOKEN);

    const [renewed] = await find(userId);

    assert.equal(await testDb.run(() => deletePushSubscription(read)), false);

    await save(userId, nextSession, OTHER_TOKEN);

    assert.equal(await testDb.run(() => deletePushSubscription(renewed)), false);

    const [moved] = await find(userId);

    assert.equal(await testDb.run(() => deletePushSubscription({ id: moved.id, tokenHash: moved.tokenHash })), true);
    assert.equal(await testDb.run(() => deletePushSubscription({ id: moved.id, tokenHash: moved.tokenHash })), false);
    assert.deepEqual(await readDevices(), []);
  });

  test('refuses an id that is no UUID and a hash that is no SHA-256 in lower-case hex, deleting nothing', async () => {
    const userId = await insertUser();
    const id = await save(userId, await insertSession(userId));
    const tokenHash = sha256(TOKEN);

    await mapSeries(WRONG_IDS, (wrong) => assert.rejects(
      testDb.run(() => deletePushSubscription({ id: wrong, tokenHash })),
      typeErrorOf(/^deletePushSubscription\(\{ id, tokenHash \}\) requires the UUID of a push subscription$/),
    ));
    await mapSeries([undefined, '', TOKEN, tokenHash.toUpperCase(), tokenHash.slice(1), `${tokenHash}0`], (wrong) => assert.rejects(
      testDb.run(() => deletePushSubscription({ id, tokenHash: wrong })),
      typeErrorOf(HASH_REFUSAL),
    ));
    assert.equal((await readDevices()).length, 1);
  });
});

describe('deleteSessionPushSubscription', { skip: testDb.skip }, () => {
  test('deletes the device of the session of the user, once, and none of another session or of a session of another user', async () => {
    const [userId, other] = await mapSeries([1, 2], () => insertUser());
    const [sessionId, kept] = await mapSeries([1, 2], () => insertSession(userId));
    const otherSession = await insertSession(other);

    await save(userId, sessionId, TOKEN);

    const keptId = await save(userId, kept, OTHER_TOKEN);
    const otherId = await save(other, otherSession, uuidv7());

    function remove(userIdOf, sessionIdOf) {
      return testDb.run(() => deleteSessionPushSubscription({ userId: userIdOf, sessionId: sessionIdOf }));
    }

    assert.equal(await remove(other, sessionId), false);
    assert.equal(await remove(userId, sessionId), true);
    assert.equal(await remove(userId, sessionId), false);
    assert.deepEqual((await readDevices()).map((device) => device.id).toSorted(), [keptId, otherId].toSorted());
    await assert.rejects(remove(userId, 'current'), typeErrorOf(/requires the UUID of a session$/));
    await assert.rejects(remove(null, sessionId), typeErrorOf(/requires the UUID of a user$/));
  });
});

describe('deleteEndedPushSubscriptions', { skip: testDb.skip }, () => {
  test('deletes the devices of the sessions that are revoked or have expired, and keeps those of the live ones', async () => {
    const userId = await insertUser();
    const sessions = await insertSessionsOfEveryState(userId);
    const ids = Object.fromEntries(await mapSeries(Object.entries(sessions), async ([state, sessionId]) => [state, await insertDevice(userId, sessionId)]));

    assert.equal(await cleanUp(), 3);
    assert.deepEqual((await readDevices()).map((device) => device.id), [ids.live]);
    assert.equal(await cleanUp(), 0);
  });

  test('deletes at most limit devices in a call, those of the smaller ids first', async () => {
    const userId = await insertUser();
    const nowMs = await readDbNowMs();
    const ended = await mapSeries([1, 2, 3], () => insertSession(userId, { revokedAt: new Date(nowMs - HOUR_MS) }));
    const ids = await mapSeries(ended, (sessionId) => insertDevice(userId, sessionId));
    const steps = await mapSeries([2, 2, 2], async (limit) => ({ count: await cleanUp(limit), left: (await readDevices()).map((device) => device.id) }));

    assert.deepEqual(steps, [
      { count: 2, left: [ids[2]] },
      { count: 1, left: [] },
      { count: 0, left: [] },
    ]);
  });

  test('runs as push_subscription.cleanup of the scheduler, a batch at a time up to its ceiling, and needs no age in its settings', async () => {
    const userId = await insertUser();
    const nowMs = await readDbNowMs();
    const ended = await mapSeries([1, 2, 3], () => insertSession(userId, { expiresAt: new Date(nowMs - HOUR_MS) }));

    await mapSeries(ended, (sessionId) => insertDevice(userId, sessionId));

    function runJob() {
      return testDb.run(() => JOB_HANDLERS[JOB.PUSH_SUBSCRIPTION_CLEANUP].run({
        settings: { batchSize: 2, maxBatches: 1 },
        slot: SLOT,
        signal: new AbortController().signal,
        cursor: null,
      }));
    }

    assert.deepEqual(await runJob(), { count: 2, batches: 1, isCapped: true });
    assert.deepEqual(await runJob(), { count: 1, batches: 1, isCapped: false });
    assert.deepEqual(await readDevices(), []);
  });

  test('refuses a limit that is not a positive integer, and a transaction of another level around it, deleting nothing', async () => {
    const userId = await insertUser();
    const nowMs = await readDbNowMs();

    await insertDevice(userId, await insertSession(userId, { revokedAt: new Date(nowMs - HOUR_MS) }));

    await mapSeries([undefined, null, 0, -1, 1.5, '2'], (limit) => assert.rejects(
      testDb.run(() => deleteEndedPushSubscriptions({ limit })),
      typeErrorOf(LIMIT_REFUSAL),
    ));
    await assert.rejects(testDb.run(() => deleteEndedPushSubscriptions()), typeErrorOf(LIMIT_REFUSAL));
    await mapSeries([undefined, ISOLATION_LEVEL.REPEATABLE_READ], (isolation) => assert.rejects(
      testDb.run(() => withTransaction(() => deleteEndedPushSubscriptions({ limit: LIMIT }), { isolation })),
      { name: 'TypeError', message: LEVEL_REFUSAL },
    ));
    assert.equal((await readDevices()).length, 1);
  });
});
