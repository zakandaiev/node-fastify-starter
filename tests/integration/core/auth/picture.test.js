import { createHttpConfig } from '#config/http.js';
import { createOauthConfig } from '#config/oauth.js';
import { linkProvider } from '#core/auth/account.js';
import { copyProviderPicture } from '#core/auth/picture.js';
import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { isImageQueueIdle, processImage } from '#core/image/index.js';
import { isStorageKey, toStorageKey } from '#core/storage/key.js';
import { createTaskDrain } from '#core/task/drain.js';
import { enqueueTask } from '#core/task/index.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import { updateOwnProfile } from '#modules/users/users.service.js';
import { timeIt } from '#root/tests/helper/async.js';
import {
  createTestDb,
  findSessionId,
  isCommitPacket,
  killSession,
  SMALL_POOL,
} from '#root/tests/helper/db.js';
import { appErrorOf, REFUSAL, typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  createImage,
  createUploadSection,
  listStored,
  removeTestUploads,
} from '#root/tests/helper/multipart.js';
import { createPictureServer } from '#root/tests/helper/oauth.js';
import { createTcpProxy, createTestRedis } from '#root/tests/helper/redis.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import {
  connectAppRedis,
  insertIdentity,
  insertUser,
  profileOf,
  runInApp,
  signInByProvider,
  TEST_REQUEST,
  verifiedProfileOf,
} from '#root/tests/helper/session.js';
import { createBotApiReceiver, readTelegramSection, TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { mapSeries, sleep } from '#utils/async.js';
import { convertStringToMs, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { detectMime } from '#utils/mime.js';
import { freezeDeep, omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm } from 'node:fs/promises';
import nodePath from 'node:path';
import {
  after,
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import sharp from 'sharp';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

after(() => removeTestUploads());

const LOOPBACK = '127.0.0.1';
const LOOPBACK_NETWORK = '127.0.0.1/32';
const PROVIDER_ID = 'pictures';
const OFF_PROVIDER_ID = 'pictures-off';
const PLAIN_PROVIDER_ID = 'plain';
const GONE_PROVIDER_ID = 'gone';
const SERVICE = `picture-${PROVIDER_ID}`;

const OAUTH_DEFAULTS = createOauthConfig({});

// The record of Google, its rule for the size of a picture included, with this machine for the host of its pictures and
// credentials: the task copies the picture of a provider that is on.
const GOOGLE = OAUTH_DEFAULTS.providers[0];
const PROVIDER = freezeDeep({
  ...GOOGLE,
  id: PROVIDER_ID,
  name: 'Pictures',
  pictureHosts: [LOOPBACK],
  clientId: 'pictures-client',
  clientSecret: 'pictures-secret',
});

// The same record without credentials, as env leaves a provider off.
const OFF_PROVIDER = freezeDeep({
  ...PROVIDER,
  id: OFF_PROVIDER_ID,
  name: 'Pictures off',
  clientId: null,
  clientSecret: null,
});

// A record that reads no picture of a profile, and so names no hosts of pictures.
const PLAIN_PROVIDER = freezeDeep({
  ...PROVIDER,
  id: PLAIN_PROVIDER_ID,
  name: 'Plain',
  claims: omit(GOOGLE.claims, ['picture']),
  pictureHosts: undefined,
  pictureSize: undefined,
});

// The record the Mini App signs in through, without credentials, as env leaves its sign-in through OIDC off: the bot of
// the Telegram channel alone turns it on. This machine is the host of its pictures.
const MINI_APP_PROVIDER_ID = OAUTH_DEFAULTS.miniApp.providerId;
const MINI_APP_PROVIDER = freezeDeep({
  ...OAUTH_DEFAULTS.providers.find((provider) => provider.id === MINI_APP_PROVIDER_ID),
  pictureHosts: [LOOPBACK],
});
const MINI_APP_SERVICE = `picture-${MINI_APP_PROVIDER_ID}`;

const PICTURE_TIMEOUT = '1s';
const PICTURE_TIMEOUT_MS = 1000;

// The millisecond clock of libuv floors the moment a timer starts at: a timer may fire a millisecond early.
const TIMER_SLACK_MS = 5;
const QUICK_MS = 2000;

// A delay of the backoff is rounded to a whole millisecond.
const ROUNDING_MS = 1;

// Far above every picture of the tests, and a body one byte longer is cheap to send.
const MAX_BYTES = 64 * 1024;
const HTTP_DEFAULTS = createHttpConfig();

const PNG_TYPE = 'image/png';
const WEBP_TYPE = 'image/webp';
const ACCEPTED_TYPES = 'image/jpeg, image/png, image/webp';
const PICTURE = await createImage(800, 600).png().toBuffer();
const AVATAR_SIZE = Object.freeze([512, 384]);
const PICTURE_PATH = '/a/photo.png';
const FOREIGN_PICTURE_URL = 'https://lh3.googleusercontent.com/a/photo.png';

// A picture of 96 pixels as Google names it, and the address the rule of its record asks for first.
const CLAIM_PATH = '/a/ACg8ocJ4mVqTnXk2bW9pLr7sYd0fHe3uZa1cQo5iGj8tEw6xNy=s96-c';
const RESIZED_PATH = '/a/ACg8ocJ4mVqTnXk2bW9pLr7sYd0fHe3uZa1cQo5iGj8tEw6xNy=s512-c';
const SMALL_PICTURE = await createImage(96, 96).png().toBuffer();
const SMALL_SIZE = Object.freeze([96, 96]);

// A resized address that fails this late leaves the next one the rest of the deadline: given a timeout of its own,
// the next one would end the attempt this much later.
const LATE_FAILURE_MS = 700;

// Each a decode of tens of milliseconds, one after another: together they hold the image queue for about a second.
const HEAVY_PICTURE = await createImage(6000, 6000).png().toBuffer();
const HEAVY_DECODES = 24;

// A name the path of a picture may carry: no line of the log may hold it.
const USER_NAME = 'anna.kovalenko';
const NOT_A_PICTURE = '<p>Not a picture</p>';

// Paths of an upstream that is down until the test brings it up.
const UNAVAILABLE_PATH = '/unavailable/photo.png';
const CUT_PATH = '/cut/photo.png';

const NOT_COPIED_MESSAGE = 'The picture of a provider is not copied to the avatar';
const REMOVE_FAILED_MESSAGE = 'Failed to remove a copy of the picture of a provider';
const REQUEST_MESSAGE = 'Upstream request';
const FAILED_MESSAGE = 'Upstream request failed';

// What the storage says of a key that names a folder: EISDIR on Linux, EPERM on Windows and macOS.
const FOLDER_DELETE_ERROR = /^Storage failed to delete a file: E[A-Z]+$/;

// What a task keeps of a failure that may pass, as its last error: the type of the error, its code and its message.
const UNAVAILABLE_ERROR = 'UpstreamError::The upstream answered with a status that is not a success';
const CUT_ERROR = 'UpstreamError:ECONNRESET:The upstream could not be reached';
const TIMEOUT_ERROR = 'UpstreamError::The upstream did not answer in time';
const BUSY_ERROR = 'Error::The image queue has work: the picture of a provider is copied at a later attempt';
const DB_ERROR = /^DbError:/;

// The lock of lockUsers(), as the server lists it while it waits.
const LOCK_USERS_MARK = 'FROM users WHERE id IN';

const AVATAR_SQL = 'SELECT avatar_key FROM users WHERE id = :id';
const SET_AVATAR_SQL = 'UPDATE users SET avatar_key = :avatarKey WHERE id = :id';
const STATUS_SQL = 'UPDATE users SET status = :status WHERE id = :id';
const DELETE_SQL = 'DELETE FROM users WHERE id = :id';
const IDENTITY_ID_SQL = 'SELECT id FROM user_identities WHERE provider = :provider AND provider_user_id = :subject';
const TASKS_SQL = `
  SELECT type, payload, dedup_key, status, attempts, claim_token, last_error
  FROM tasks
  WHERE user_id = :userId
  ORDER BY created_at, id
`;
const DUE_AT_SQL = 'SELECT next_attempt_at FROM tasks WHERE user_id = :userId';
// A minute in the past: the clock of the database steps back now and then, and a row due "now" may not be due for the
// next claim.
const MAKE_DUE_SQL = 'UPDATE tasks SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE user_id = :userId';
// As a worker leaves its task when it ends between the write of the key and the record of the outcome: claimed, and its
// lease over.
const ABANDON_SQL = `
  UPDATE tasks
  SET status = :status, claim_token = :claimToken, done_at = NULL, next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 MINUTE
  WHERE user_id = :userId
`;
// As a recovery after the lease and the claim of another attempt leave a task.
const RECLAIM_SQL = 'UPDATE tasks SET claim_token = :claimToken, attempts = attempts + 1 WHERE user_id = :userId';
const CLEAR_TASKS_SQL = 'DELETE FROM tasks';

// A way of failing for each first segment of the path.
const FAILURES = freezeDeep({
  missing: { status: 404, headers: { 'content-type': PNG_TYPE }, body: PICTURE },
  page: { status: 200, headers: { 'content-type': 'text/html' }, body: NOT_A_PICTURE },
  forged: { status: 200, headers: { 'content-type': PNG_TYPE }, body: NOT_A_PICTURE },
  large: { status: 200, headers: { 'content-type': PNG_TYPE }, body: 'x'.repeat(MAX_BYTES + 1) },
  away: { status: 302, headers: { location: 'http://evil.example.test/photo.png' }, body: '' },
});

const NOTHING_DRAINED = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});

const TAKEN = Object.freeze({ status: 'cancelled', reason: 'taken' });
const AVATAR_CHANGED = 'avatar-changed';

// The bytes of the photo a route stores: the service reads its key alone.
const OWN_AVATAR_BYTES = Buffer.from('the bytes of an encoded avatar');

const FORBIDDEN = appErrorOf(REFUSAL.FORBIDDEN);
const SIGNATURE = 'copyProviderPicture({ userId, provider, pictureUrl, task })';

const sink = createLogSink();
let fastify = null;
let root = null;

function buildPictureApp({ env = {}, oauth = {}, ...sections } = {}) {
  return testDb.buildApp({
    ...sections,
    env,
    db: SMALL_POOL,
    logger: { level: 'info', stream: sink.stream },
    oauth: { providers: [PROVIDER, OFF_PROVIDER, PLAIN_PROVIDER, MINI_APP_PROVIDER], pictureTimeout: PICTURE_TIMEOUT, ...oauth },
    http: { external: { ...HTTP_DEFAULTS.external, allowedPrivateNetworks: [LOOPBACK_NETWORK], maxBytes: MAX_BYTES } },
    upload: createUploadSection(),
  });
}

async function openProxiedApp(t) {
  const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));
  const app = await buildPictureApp({ env: proxy.databaseEnv });

  t.after(() => app.close());
  await connectAppRedis(app);

  return { app, proxy };
}

// The bot of the Telegram channel set, at a receiver of the test: the Mini App is on unless "oauth" turns it off.
async function openBotApp(t, oauth = {}) {
  const receiver = await createBotApiReceiver(t);
  const app = await buildPictureApp({ env: TELEGRAM_BOT_ENV, oauth, notification: { telegram: readTelegramSection(receiver) } });

  t.after(() => app.close());
  await connectAppRedis(app);

  return app;
}

function signIn(profile, app = fastify, providerId = PROVIDER_ID) {
  return signInByProvider(app, providerId, profile);
}

// The user of a first sign-in through the provider, with a profile that has this picture.
async function signInWithPicture(pictureUrl, app = fastify, providerId = PROVIDER_ID) {
  const { userId } = await signIn(profileOf({ pictureUrl }), app, providerId);

  return userId;
}

function link(userId, profile) {
  return runInApp(fastify, () => linkProvider({
    userId,
    providerId: PROVIDER_ID,
    profile,
    request: TEST_REQUEST,
  }));
}

// The tasks as a worker drains them, in the context of the app: its config, its database and its storage.
function drainTasks(app = fastify) {
  return runInApp(app, () => createTaskDrain().drain());
}

function readDbNow() {
  return testDb.run(() => now());
}

async function readAvatarKey(id) {
  const [row] = await testDb.readRows(AVATAR_SQL, { id });

  return row.avatar_key;
}

function readTasks(userId) {
  return testDb.readRows(TASKS_SQL, { userId });
}

// How each task of the user has ended so far: its status, the attempts it has taken and its last error.
async function readOutcomes(userId) {
  return (await readTasks(userId)).map((task) => [task.status, task.attempts, task.last_error]);
}

async function readDueAt(userId) {
  const [row] = await testDb.readRows(DUE_AT_SQL, { userId });

  return row.next_attempt_at;
}

// The next attempt of the tasks of the user is due at once: their backoff is skipped.
function makeDue(userId) {
  return testDb.readRows(MAKE_DUE_SQL, { userId });
}

// The user sets an avatar of their own through updateOwnProfile(), with a stored file as the route hands it over.
async function setOwnAvatar(userId) {
  const key = toStorageKey('webp');

  await fastify.storage.put(key, OWN_AVATAR_BYTES);

  return runInApp(fastify, () => updateOwnProfile({ userId, input: {}, avatar: { key } }));
}

function removeOwnAvatar(userId) {
  return runInApp(fastify, () => updateOwnProfile({ userId, input: { avatar: null } }));
}

async function readIdentityId(subject) {
  const [row] = await testDb.readRows(IDENTITY_ID_SQL, { provider: PROVIDER_ID, subject });

  return row.id;
}

// The task a new identity of the profile sets, as it waits for its first attempt.
async function pictureTaskOf(userId, profile) {
  return {
    type: TASK_TYPE.USER_PROVIDER_PICTURE,
    payload: { userId, providerId: PROVIDER_ID, pictureUrl: profile.pictureUrl },
    dedup_key: `picture:${await readIdentityId(profile.subject)}`,
    status: OUTBOX_STATUS.PENDING,
    attempts: 0,
    claim_token: null,
    last_error: null,
  };
}

// By the clock of the database: due one step of the backoff of the app after the moment the attempt was recorded, which
// lies between "from" and "to", give or take the spread of the step.
function assertFirstBackoff(dueAt, [from, to]) {
  const { backoff: [step], backoffSpread } = fastify.config.worker;
  const stepMs = convertStringToMs(step);
  const isInside = dueAt - from >= stepMs * (1 - backoffSpread) - ROUNDING_MS && dueAt - to <= stepMs * (1 + backoffSpread) + ROUNDING_MS;

  assert.ok(isInside, `${dueAt.toISOString()} is not one step of the backoff after ${from.toISOString()}..${to.toISOString()}`);
}

function watchLog() {
  const start = sink.lines.length;

  return (message) => findLogLines({ lines: sink.lines.slice(start) }, message);
}

function readWarnings(lines) {
  return lines.map((line) => [line.level, line.userId, line.providerId, line.reason]);
}

// The root holds the files of the tests before this one too.
async function watchRoot() {
  const stored = await listStored(root);

  return async () => (await listStored(root)).filter((name) => !stored.includes(name));
}

function answerPicture(request, response) {
  response.writeHead(200, { 'content-type': PNG_TYPE });
  response.end(PICTURE);
}

function writeFailure(response, { status, headers, body }) {
  response.writeHead(status, headers);
  response.end(body);
}

function answerFailure(request, response) {
  writeFailure(response, FAILURES[request.url.split('/')[1]]);
}

function answerTooLarge(request, response) {
  writeFailure(response, FAILURES.large);
}

function answerSmallPicture(request, response) {
  response.writeHead(200, { 'content-type': PNG_TYPE });
  response.end(SMALL_PICTURE);
}

function answerMissing(request, response) {
  response.writeHead(404, { 'content-type': PNG_TYPE });
  response.end();
}

async function answerMissingLate(request, response) {
  await sleep(LATE_FAILURE_MS);
  answerMissing(request, response);
}

function answerUnavailable(request, response) {
  response.writeHead(503, { 'content-type': PNG_TYPE });
  response.end();
}

// The connection ends without an answer: the network fails the call, not the upstream.
function answerCut(request) {
  request.socket.destroy();
}

const DOWN_ANSWERS = Object.freeze({ [UNAVAILABLE_PATH]: answerUnavailable, [CUT_PATH]: answerCut });

function answerPaths(answers) {
  return (request, response) => (answers[request.url] ?? answerMissing)(request, response);
}

function toPictureUrl(server, path = PICTURE_PATH) {
  return `${server.url}${path}`;
}

function readPaths(server) {
  return server.requests.map((request) => request.path);
}

async function readStoredImage(key) {
  const { format, width, height } = await sharp(await readFile(nodePath.join(root, key))).metadata();

  return [format, width, height];
}

// The work of uploads, which a copy does not wait behind.
function holdImageQueue() {
  return Array.from({ length: HEAVY_DECODES }, () => runInApp(fastify, () => processImage(HEAVY_PICTURE, IMAGE_PROFILE.AVATAR)));
}

// A server that answers once the test lets it: what the test does in between happens while the picture comes.
async function createSlowServer(t) {
  const asked = Promise.withResolvers();
  const released = Promise.withResolvers();
  const server = await createPictureServer(t, async (request, response) => {
    asked.resolve();
    await released.promise;
    answerPicture(request, response);
  });

  t.after(() => released.resolve());

  return { ...server, asked: asked.promise, release: released.resolve };
}

// The task of a first sign-in, drained while its picture comes.
async function drainSlowly(t, server, app = fastify) {
  const userId = await signInWithPicture(toPictureUrl(server), app);
  const draining = drainTasks(app);

  t.after(() => Promise.allSettled([draining]));
  await Promise.race([server.asked, draining]);
  assert.equal(server.requests.length, 1, 'The drain has ended before it asked for the picture');

  return { userId, draining };
}

describe('copyProviderPicture: what it takes', () => {
  test('refuses a user that is no UUID, a record that names no pictureHosts, an address of a picture that is not one and a task without the UUIDs of its row and of its claim, before any fetch', async () => {
    const pictureUrl = 'https://lh3.googleusercontent.com/a/photo.png';
    const userId = uuidv7();
    const task = { id: uuidv7(), claimToken: uuidv7() };
    const cases = [
      [{ userId: 'user-1', provider: GOOGLE, pictureUrl }, `${SIGNATURE} requires the UUID of a user`],
      [{ userId, provider: null, pictureUrl }, `${SIGNATURE} requires the record of a provider of config.oauth that names its pictureHosts`],
      [{ userId, provider: { ...GOOGLE, pictureHosts: undefined }, pictureUrl }, `${SIGNATURE} requires the record of a provider of config.oauth that names its pictureHosts`],
      [{ userId, provider: GOOGLE, pictureUrl: 'http://lh3.googleusercontent.com/a/photo.png' }, `${SIGNATURE} requires pictureUrl, the address of the picture a profile gives`],
      [{ userId, provider: GOOGLE }, `${SIGNATURE} requires pictureUrl, the address of the picture a profile gives`],
      [{ userId, provider: GOOGLE, pictureUrl }, `${SIGNATURE} requires the UUID of a task`],
      [{
        userId,
        provider: GOOGLE,
        pictureUrl,
        task: { ...task, id: 'task-1' },
      }, `${SIGNATURE} requires the UUID of a task`],
      [{
        userId,
        provider: GOOGLE,
        pictureUrl,
        task: { id: task.id },
      }, `${SIGNATURE} requires the UUID of the claim of a task`],
    ];

    await Promise.all(cases.map(([options, message]) => assert.rejects(copyProviderPicture(options), typeErrorOf(message))));
    await assert.rejects(copyProviderPicture(), typeErrorOf(`${SIGNATURE} requires the UUID of a user`));
  });
});

describe('the picture of a provider', { skip: testRedis.skip || testDb.skip }, () => {
  before(async () => {
    await up();

    fastify = await buildPictureApp();
    root = fastify.config.upload.storage.root;
    await connectAppRedis(fastify);
  });

  after(() => fastify?.close());

  // A drain takes every task that is due: each test drains its own alone.
  beforeEach(() => testDb.readRows(CLEAR_TASKS_SQL));

  describe('the task of a copy', () => {
    test('is set by a first sign-in through a provider whose profile has a picture, which does not wait for it, and its drain stores the WebP of the avatar profile and writes its key to users.avatar_key', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPicture);
      const profile = profileOf({ pictureUrl: toPictureUrl(server) });
      const { userId } = await signIn(profile);
      const waiting = await readTasks(userId);
      const atSignIn = [await readAvatarKey(userId), server.requests.length];
      const drained = await drainTasks();
      const key = await readAvatarKey(userId);
      const stored = await readFile(nodePath.join(root, key));
      const { format, width, height } = await sharp(stored).metadata();

      assert.deepEqual(atSignIn, [null, 0]);
      assert.deepEqual(waiting, [await pictureTaskOf(userId, profile)]);
      assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 1 });
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.DONE, 1, null]]);
      assert.ok(isStorageKey(key) && key.endsWith('.webp'), String(key));
      assert.deepEqual(await listAdded(), [key]);
      assert.equal(detectMime(stored), WEBP_TYPE);
      assert.deepEqual([format, width, height], ['webp', ...AVATAR_SIZE]);
      assert.deepEqual(server.requests.map(({ method, path, headers }) => [method, path, headers.accept]), [['GET', PICTURE_PATH, ACCEPTED_TYPES]]);
      assert.deepEqual(watch(REQUEST_MESSAGE).map((line) => line.upstream.service), [SERVICE]);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
    });

    test('is set by no sign-in of an identity the user has: an avatar the user has removed does not come back, and a user without one stays so', async (t) => {
      const server = await createPictureServer(t, answerPicture);
      const profile = profileOf({ pictureUrl: toPictureUrl(server) });
      const { userId } = await signIn(profile);

      await drainTasks();

      const copied = await readAvatarKey(userId);

      await removeOwnAvatar(userId);

      const bareId = await insertUser(testDb);
      const bareSubject = await insertIdentity(testDb, { userId: bareId, provider: PROVIDER_ID });

      await mapSeries([profile, profileOf({ subject: bareSubject, pictureUrl: toPictureUrl(server) })], (known) => signIn(known));

      const drained = await drainTasks();

      assert.ok(isStorageKey(copied), String(copied));
      assert.deepEqual(drained, NOTHING_DRAINED);
      assert.deepEqual(await mapSeries([userId, bareId], (id) => readAvatarKey(id)), [null, null]);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.DONE, 1, null]]);
      assert.deepEqual(await readTasks(bareId), []);
      assert.equal((await listStored(root)).includes(copied), false);
      assert.equal(server.requests.length, 1);
    });

    test('is set by a merge by the email into a user without an avatar, and not into one who has one', async (t) => {
      const server = await createPictureServer(t, answerPicture);
      const ownKey = toStorageKey('webp');
      const emails = ['merge.bare@example.com', 'merge.owner@example.com'];
      const userIds = await mapSeries([null, ownKey], (avatarKey, index) => insertUser(testDb, { email: emails[index], emailVerifiedAt: nowUtc(), avatarKey }));
      const profiles = emails.map((email) => verifiedProfileOf(email, { pictureUrl: toPictureUrl(server) }));
      const issued = await mapSeries(profiles, (profile) => signIn(profile));
      const waiting = await mapSeries(userIds, (userId) => readTasks(userId));

      await drainTasks();

      assert.deepEqual(issued.map((session) => session.userId), userIds);
      assert.deepEqual(waiting, [[await pictureTaskOf(userIds[0], profiles[0])], []]);
      assert.ok(isStorageKey(await readAvatarKey(userIds[0])));
      assert.equal(await readAvatarKey(userIds[1]), ownKey);
      assert.equal(server.requests.length, 1);
    });

    test('is set by a link of a new identity to a user without an avatar, which does not wait for it, and neither by a link to one who has one nor by a link of an identity the user has', async (t) => {
      const server = await createPictureServer(t, answerPicture);
      const ownKey = toStorageKey('webp');
      const [bareId, ownerId] = await mapSeries([null, ownKey], (avatarKey) => insertUser(testDb, { avatarKey }));
      const profile = profileOf({ pictureUrl: toPictureUrl(server) });
      const linked = await link(bareId, profile);
      const kept = await link(ownerId, profileOf({ pictureUrl: toPictureUrl(server) }));

      await link(bareId, profile);

      const waiting = await mapSeries([bareId, ownerId], (userId) => readTasks(userId));
      const requestedAtLink = server.requests.length;

      await drainTasks();

      assert.deepEqual([linked.id, linked.avatarKey, requestedAtLink], [bareId, null, 0]);
      assert.deepEqual([kept.id, kept.avatarKey], [ownerId, ownKey]);
      assert.deepEqual(waiting, [[await pictureTaskOf(bareId, profile)], []]);
      assert.ok(isStorageKey(await readAvatarKey(bareId)));
      assert.equal(await readAvatarKey(ownerId), ownKey);
      assert.equal(server.requests.length, 1);
    });

    test('is set by no sign-in through a record that names no hosts of pictures, nor by a profile without a picture', async () => {
      const plain = await signInByProvider(fastify, PLAIN_PROVIDER_ID, profileOf({ pictureUrl: FOREIGN_PICTURE_URL }));
      const bare = await signIn(profileOf());

      assert.deepEqual(await mapSeries([plain.userId, bare.userId], (userId) => readTasks(userId)), [[], []]);
    });

    test('is set for no blocked user, whose sign-in and link are refused with AUTHORIZATION_ERROR', async (t) => {
      const server = await createPictureServer(t, answerPicture);
      const profile = profileOf();
      const { userId } = await signIn(profile);

      await testDb.readRows(STATUS_SQL, { id: userId, status: USER_STATUS.BLOCKED });
      await assert.rejects(signIn({ ...profile, pictureUrl: toPictureUrl(server) }), FORBIDDEN);
      await assert.rejects(link(userId, profileOf({ pictureUrl: toPictureUrl(server) })), FORBIDDEN);

      assert.deepEqual(await readTasks(userId), []);
      assert.deepEqual(server.requests, []);
      assert.equal(await readAvatarKey(userId), null);
    });
  });

  describe('a copy that is cancelled', () => {
    test('cancels the task of a 404, a page, bytes that are no image, a body over the limit and a redirect off the hosts of the record, with a warning each, the avatar empty and no file', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerFailure);
      const cases = [
        ['missing', 'fetch', 'status'],
        ['page', 'fetch', 'refused-type'],
        ['forged', 'image', 'image'],
        ['large', 'fetch', 'too-large'],
        ['away', 'fetch', 'refused-host'],
      ];
      const userIds = await mapSeries(cases, ([name]) => signInWithPicture(toPictureUrl(server, `/${name}/${USER_NAME}.png`)));
      const drained = await drainTasks();
      const warnings = watch(NOT_COPIED_MESSAGE);

      assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: cases.length });
      assert.deepEqual(await mapSeries(userIds, (userId) => readOutcomes(userId)), cases.map(([, reason]) => [[OUTBOX_STATUS.CANCELLED, 1, reason]]));
      assert.deepEqual(await mapSeries(userIds, (userId) => readAvatarKey(userId)), userIds.map(() => null));
      assert.deepEqual(readWarnings(warnings), userIds.map((userId, index) => [LOG_LEVEL.WARN, userId, PROVIDER_ID, cases[index][1]]));
      assert.deepEqual(warnings.map((line) => line.err?.cause.reason ?? line.check), cases.map(([, , cause]) => cause));
      assert.deepEqual(server.requests.map((request) => request.path.split('/')[1]), cases.map(([name]) => name));
      assert.deepEqual(await listAdded(), []);
      assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
    });

    test('cancels the task of a provider that is off and of one the config no longer knows with "provider-off", and fetches nothing', async (t) => {
      const watch = watchLog();
      const server = await createPictureServer(t, answerPicture);
      const { userId: offId } = await signInByProvider(fastify, OFF_PROVIDER_ID, profileOf({ pictureUrl: toPictureUrl(server) }));
      const goneId = await insertUser(testDb);

      await runInApp(fastify, () => withTransaction(() => enqueueTask({
        type: TASK_TYPE.USER_PROVIDER_PICTURE,
        userId: goneId,
        payload: { userId: goneId, providerId: GONE_PROVIDER_ID, pictureUrl: toPictureUrl(server) },
      })));

      const drained = await drainTasks();

      assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 2 });
      assert.deepEqual(await mapSeries([offId, goneId], (userId) => readOutcomes(userId)), [[[OUTBOX_STATUS.CANCELLED, 1, 'provider-off']], [[OUTBOX_STATUS.CANCELLED, 1, 'provider-off']]]);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, offId, OFF_PROVIDER_ID, 'provider-off'], [LOG_LEVEL.WARN, goneId, GONE_PROVIDER_ID, 'provider-off']]);
      assert.deepEqual(server.requests, []);
      assert.deepEqual(await mapSeries([offId, goneId], (userId) => readAvatarKey(userId)), [null, null]);
    });

    test('cancels the task with "taken" when the user sets an avatar while the picture comes: that avatar stays, and the copy nobody took is removed', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createSlowServer(t);
      const ownKey = toStorageKey('webp');
      const { userId, draining } = await drainSlowly(t, server);

      await testDb.readRows(SET_AVATAR_SQL, { id: userId, avatarKey: ownKey });
      server.release();
      await draining;

      assert.equal(await readAvatarKey(userId), ownKey);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 1, 'taken']]);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']]);
      assert.deepEqual(await listAdded(), []);
    });

    test('cancels the task with "taken" when the user is blocked while the picture comes, and removes the copy', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server);

      await testDb.readRows(STATUS_SQL, { id: userId, status: USER_STATUS.BLOCKED });
      server.release();
      await draining;

      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 1, 'taken']]);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']]);
      assert.deepEqual(await listAdded(), []);
    });

    test('gives "taken" for the copy of a user deleted or blocked before it, removes the copy and writes nothing', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPicture);
      const [deletedId, blockedId] = await mapSeries(['deleted', 'blocked'], () => insertUser(testDb));
      const task = { id: uuidv7(), claimToken: uuidv7() };

      await testDb.readRows(DELETE_SQL, { id: deletedId });
      await testDb.readRows(STATUS_SQL, { id: blockedId, status: USER_STATUS.BLOCKED });

      const copied = await mapSeries([deletedId, blockedId], (userId) => runInApp(fastify, () => copyProviderPicture({
        userId,
        provider: PROVIDER,
        pictureUrl: toPictureUrl(server),
        task,
      })));

      assert.deepEqual(copied, [TAKEN, TAKEN]);
      assert.equal(await readAvatarKey(blockedId), null);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [deletedId, blockedId].map((userId) => [LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']));
      assert.equal(server.requests.length, 2);
      assert.deepEqual(await listAdded(), []);
    });

    test('cancels the task with "taken" when the user sets an avatar and removes it again while the picture comes: the change has cancelled the task, so the copy is written nowhere and removed', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server);

      await setOwnAvatar(userId);
      await removeOwnAvatar(userId);
      server.release();
      await draining;

      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 1, AVATAR_CHANGED]]);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']]);
      assert.deepEqual(await listAdded(), []);
    });

    test('gives "taken" to an attempt whose task another attempt has claimed while the picture came, as a recovery after the lease does: it writes nothing over that claim and removes its copy', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server);
      const claimToken = uuidv7();

      await testDb.readRows(RECLAIM_SQL, { userId, claimToken });
      server.release();
      await draining;

      const [task] = await readTasks(userId);

      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual([task.status, task.attempts, task.claim_token], [OUTBOX_STATUS.PROCESSING, 2, claimToken]);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']]);
      assert.deepEqual(await listAdded(), []);
    });

    test('gives "taken" all the same when the copy nobody took cannot be removed, with a warning that says so', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const keeper = await testDb.openKeeper(t);
      const server = await createPictureServer(t, answerPicture);
      const userId = await insertUser(testDb, { status: USER_STATUS.BLOCKED });

      await keeper.holdRow(TABLE.USERS, userId);

      const copying = runInApp(fastify, () => copyProviderPicture({
        userId,
        provider: PROVIDER,
        pictureUrl: toPictureUrl(server),
        task: { id: uuidv7(), claimToken: uuidv7() },
      }));

      t.after(() => Promise.allSettled([copying]));

      const sessionId = await Promise.race([findSessionId(testDb, LOCK_USERS_MARK), copying]);

      assert.ok(Number.isInteger(sessionId), 'The copy has ended before it waited for the row of its user');

      const [key] = await listAdded();
      const copyPath = nodePath.join(root, key);

      t.after(() => rm(copyPath, { recursive: true, force: true }));
      await rm(copyPath);
      await mkdir(copyPath);
      await keeper.release();

      const outcome = await copying;
      const [removal, ...others] = watch(REMOVE_FAILED_MESSAGE);

      assert.deepEqual(outcome, TAKEN);
      assert.deepEqual([removal.level, others], [LOG_LEVEL.WARN, []]);
      assert.match(removal.err.message, FOLDER_DELETE_ERROR);
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), [[LOG_LEVEL.WARN, userId, PROVIDER_ID, 'taken']]);
      assert.equal(await readAvatarKey(userId), null);
    });
  });

  describe('a copy of a sign-in through the Mini App', () => {
    test('copies the picture of the record of Telegram, which has no credentials, while the bot of the Telegram channel turns the Mini App on', async (t) => {
      const watch = watchLog();
      const app = await openBotApp(t);
      const server = await createPictureServer(t, answerPicture);
      const userId = await signInWithPicture(toPictureUrl(server), app, MINI_APP_PROVIDER_ID);
      const drained = await drainTasks(app);
      const key = await readAvatarKey(userId);

      assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 1 });
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.DONE, 1, null]]);
      assert.ok(isStorageKey(key), String(key));
      assert.deepEqual(await listStored(app.config.upload.storage.root), [key]);
      assert.deepEqual(readPaths(server), [PICTURE_PATH]);
      assert.deepEqual(watch(REQUEST_MESSAGE).map((line) => line.upstream.service), [MINI_APP_SERVICE]);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
    });

    test('cancels the task of the record of Telegram with "provider-off" and fetches nothing once a worker finds the Mini App off: config.oauth.miniApp null, or no bot of the Telegram channel', async (t) => {
      const watch = watchLog();
      const server = await createPictureServer(t, answerPicture);
      const [onApp, offApp] = await mapSeries([{}, { miniApp: null }], (oauth) => openBotApp(t, oauth));
      const offId = await signInWithPicture(toPictureUrl(server), onApp, MINI_APP_PROVIDER_ID);
      const offDrained = await drainTasks(offApp);
      const botlessId = await signInWithPicture(toPictureUrl(server), onApp, MINI_APP_PROVIDER_ID);
      const botlessDrained = await drainTasks(fastify);
      const userIds = [offId, botlessId];

      assert.deepEqual([offDrained, botlessDrained], userIds.map(() => ({ ...NOTHING_DRAINED, processedCount: 1 })));
      assert.deepEqual(await mapSeries(userIds, (userId) => readOutcomes(userId)), userIds.map(() => [[OUTBOX_STATUS.CANCELLED, 1, 'provider-off']]));
      assert.deepEqual(readWarnings(watch(NOT_COPIED_MESSAGE)), userIds.map((userId) => [LOG_LEVEL.WARN, userId, MINI_APP_PROVIDER_ID, 'provider-off']));
      assert.deepEqual(server.requests, []);
      assert.deepEqual(await mapSeries(userIds, (userId) => readAvatarKey(userId)), [null, null]);
    });
  });

  describe('a task cancelled by a change of the avatar', () => {
    test('is cancelled with "avatar-changed" while it waits for its next attempt once the user sets an avatar, and stays so when they remove it again: its retry never brings the picture back', async (t) => {
      const upstream = { isUp: false };
      const server = await createPictureServer(t, (request, response) => (upstream.isUp ? answerPicture : answerUnavailable)(request, response));
      const userId = await signInWithPicture(toPictureUrl(server));

      await drainTasks();

      const retried = await readOutcomes(userId);

      await setOwnAvatar(userId);

      const afterSet = await readOutcomes(userId);

      await removeOwnAvatar(userId);
      upstream.isUp = true;
      await makeDue(userId);

      const drained = await drainTasks();

      assert.deepEqual(retried, [[OUTBOX_STATUS.PENDING, 1, UNAVAILABLE_ERROR]]);
      assert.deepEqual(afterSet, [[OUTBOX_STATUS.CANCELLED, 1, AVATAR_CHANGED]]);
      assert.deepEqual(drained, NOTHING_DRAINED);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 1, AVATAR_CHANGED]]);
      assert.equal(server.requests.length, 1);
    });

    test('is cancelled with "avatar-changed" once the user removes the avatar it has copied while its worker, which ended before it recorded the outcome, still holds it: the recovery after the lease has nothing to take back, and the picture does not come back', async (t) => {
      const server = await createPictureServer(t, answerPicture);
      const userId = await signInWithPicture(toPictureUrl(server));

      await drainTasks();

      const copied = await readAvatarKey(userId);

      await testDb.readRows(ABANDON_SQL, { userId, status: OUTBOX_STATUS.PROCESSING, claimToken: uuidv7() });
      await removeOwnAvatar(userId);

      const recovered = await drainTasks();

      await makeDue(userId);

      const retried = await drainTasks();

      assert.ok(isStorageKey(copied), String(copied));
      assert.deepEqual([recovered, retried], [NOTHING_DRAINED, NOTHING_DRAINED]);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 1, AVATAR_CHANGED]]);
      assert.equal((await listStored(root)).includes(copied), false);
      assert.equal(server.requests.length, 1);
    });
  });

  describe('a copy that may pass at a later attempt', () => {
    test('puts the task back with the backoff of its first attempt for a 5xx of the upstream and for a connection it cuts, with the error and no warning, and the next attempt copies the picture', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const upstream = { isUp: false };
      const server = await createPictureServer(t, (request, response) => (upstream.isUp ? answerPicture : DOWN_ANSWERS[request.url])(request, response));
      const userIds = await mapSeries([UNAVAILABLE_PATH, CUT_PATH], (path) => signInWithPicture(toPictureUrl(server, path)));
      const from = await readDbNow();
      const first = await drainTasks();
      const to = await readDbNow();
      const retried = await mapSeries(userIds, (userId) => readTasks(userId));
      const dueTimes = await mapSeries(userIds, (userId) => readDueAt(userId));
      const keysBefore = await mapSeries(userIds, (userId) => readAvatarKey(userId));
      const addedBefore = await listAdded();

      upstream.isUp = true;
      await mapSeries(userIds, (userId) => makeDue(userId));

      const second = await drainTasks();
      const keys = await mapSeries(userIds, (userId) => readAvatarKey(userId));

      assert.deepEqual(first, { ...NOTHING_DRAINED, processedCount: 2 });
      assert.deepEqual(retried.map(([task]) => [task.status, task.attempts, task.claim_token, task.last_error]), [
        [OUTBOX_STATUS.PENDING, 1, null, UNAVAILABLE_ERROR],
        [OUTBOX_STATUS.PENDING, 1, null, CUT_ERROR],
      ]);
      dueTimes.forEach((dueAt) => assertFirstBackoff(dueAt, [from, to]));
      assert.deepEqual([keysBefore, addedBefore], [[null, null], []]);
      assert.deepEqual(second, { ...NOTHING_DRAINED, processedCount: 2 });
      assert.deepEqual(await mapSeries(userIds, (userId) => readOutcomes(userId)), [[[OUTBOX_STATUS.DONE, 2, null]], [[OUTBOX_STATUS.DONE, 2, null]]]);
      keys.forEach((key) => assert.ok(isStorageKey(key), String(key)));
      assert.deepEqual((await listAdded()).toSorted(), keys.toSorted());
      // Each drain claims both tasks by next_attempt_at, a time of the database clock, which steps back now and then.
      assert.deepEqual([readPaths(server).slice(0, 2).toSorted(), readPaths(server).slice(2).toSorted()], [
        [CUT_PATH, UNAVAILABLE_PATH].toSorted(),
        [CUT_PATH, UNAVAILABLE_PATH].toSorted(),
      ]);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
    });

    test('puts the task back when the picture does not come within config.oauth.pictureTimeout, and the attempt ends then', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, () => {});
      const userId = await signInWithPicture(toPictureUrl(server));
      const { durationMs } = await timeIt(() => drainTasks());

      assert.ok(durationMs >= PICTURE_TIMEOUT_MS - TIMER_SLACK_MS && durationMs < PICTURE_TIMEOUT_MS + QUICK_MS, `${durationMs} ms`);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.PENDING, 1, TIMEOUT_ERROR]]);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(watch(FAILED_MESSAGE).map((line) => line.upstream.reason), ['timeout']);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
      assert.deepEqual(await listAdded(), []);
    });

    test('removes the copy when its write fails after the store, and puts the task back with the error', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const keeper = await testDb.openKeeper(t);
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server);

      await keeper.holdRow(TABLE.USERS, userId);
      server.release();
      await killSession(testDb, await findSessionId(testDb, LOCK_USERS_MARK), { isQueryOnly: true });
      await draining;
      await keeper.release();

      const [task] = await readTasks(userId);

      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual([task.status, task.attempts, task.claim_token], [OUTBOX_STATUS.PENDING, 1, null]);
      assert.match(task.last_error, DB_ERROR);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
      assert.deepEqual(await listAdded(), []);
    });

    test('removes the copy when the connection of its write is lost before the COMMIT, which took the transaction with it, and puts the task back', async (t) => {
      const listAdded = await watchRoot();
      const keeper = await testDb.openKeeper(t);
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server);

      await keeper.holdRow(TABLE.USERS, userId);
      server.release();
      await killSession(testDb, await findSessionId(testDb, LOCK_USERS_MARK));
      await draining;
      await keeper.release();

      const [task] = await readTasks(userId);

      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual([task.status, task.attempts, task.claim_token], [OUTBOX_STATUS.PENDING, 1, null]);
      assert.match(task.last_error, DB_ERROR);
      assert.deepEqual(await listAdded(), []);
    });

    test('keeps the copy when the COMMIT of its write lands and the answer never comes back, and puts the task back: the row names the copy, and the next attempt finds the avatar taken and removes its own', async (t) => {
      const { app, proxy } = await openProxiedApp(t);
      const appRoot = app.config.upload.storage.root;
      const server = await createSlowServer(t);
      const { userId, draining } = await drainSlowly(t, server, app);

      proxy.cutAnswerTo(isCommitPacket);
      server.release();
      await draining;

      const key = await readAvatarKey(userId);
      const [task] = await readTasks(userId);
      const storedAfterFirst = await listStored(appRoot);

      await makeDue(userId);
      await drainTasks(app);

      assert.ok(isStorageKey(key), String(key));
      assert.deepEqual(storedAfterFirst, [key]);
      assert.deepEqual([task.status, task.attempts, task.claim_token], [OUTBOX_STATUS.PENDING, 1, null]);
      assert.match(task.last_error, DB_ERROR);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.CANCELLED, 2, 'taken']]);
      assert.equal(await readAvatarKey(userId), key);
      assert.deepEqual(await listStored(appRoot), [key]);
      assert.equal(server.requests.length, 2);
    });
  });

  describe('a picture of the size of the avatar', () => {
    test('asks for the address the rule of the record writes for the size of the avatar and stores what it gives, without asking for the address of the claim', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPaths({ [RESIZED_PATH]: answerPicture, [CLAIM_PATH]: answerSmallPicture }));
      const userId = await signInWithPicture(toPictureUrl(server, CLAIM_PATH));

      await drainTasks();

      const key = await readAvatarKey(userId);

      assert.ok(isStorageKey(key), String(key));
      assert.deepEqual(await listAdded(), [key]);
      assert.deepEqual(await readStoredImage(key), ['webp', ...AVATAR_SIZE]);
      assert.deepEqual(readPaths(server), [RESIZED_PATH]);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
    });

    test('asks for the address of the claim once the resized one fails upstream, by a 404 or by a body over maxBytes, and stores its picture at its own size: the avatar is never enlarged', async (t) => {
      await mapSeries([[answerMissing, 'status'], [answerTooLarge, 'too-large']], async ([answerResized, reason]) => {
        const watch = watchLog();
        const listAdded = await watchRoot();
        const server = await createPictureServer(t, answerPaths({ [RESIZED_PATH]: answerResized, [CLAIM_PATH]: answerSmallPicture }));
        const userId = await signInWithPicture(toPictureUrl(server, CLAIM_PATH));

        await drainTasks();

        const key = await readAvatarKey(userId);

        assert.ok(isStorageKey(key), String(key));
        assert.deepEqual(await listAdded(), [key]);
        assert.deepEqual(await readStoredImage(key), ['webp', ...SMALL_SIZE]);
        assert.deepEqual(readPaths(server), [RESIZED_PATH, CLAIM_PATH]);
        assert.deepEqual(watch(FAILED_MESSAGE).map((line) => [line.level, line.upstream.service, line.upstream.reason]), [[LOG_LEVEL.INFO, SERVICE, reason]]);
        assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
      });
    });

    test('ends the attempt at config.oauth.pictureTimeout when the resized address does not answer, never asks for the address of the claim, and puts the task back', async (t) => {
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPaths({ [RESIZED_PATH]: () => {}, [CLAIM_PATH]: answerSmallPicture }));
      const userId = await signInWithPicture(toPictureUrl(server, CLAIM_PATH));
      const { durationMs } = await timeIt(() => drainTasks());

      assert.ok(durationMs >= PICTURE_TIMEOUT_MS - TIMER_SLACK_MS && durationMs < PICTURE_TIMEOUT_MS + QUICK_MS, `${durationMs} ms`);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(readPaths(server), [RESIZED_PATH]);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.PENDING, 1, TIMEOUT_ERROR]]);
      assert.deepEqual(await listAdded(), []);
    });

    test('gives the address of the claim what is left of config.oauth.pictureTimeout after the resized one has failed, not a timeout of its own', async (t) => {
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPaths({ [RESIZED_PATH]: answerMissingLate, [CLAIM_PATH]: () => {} }));
      const userId = await signInWithPicture(toPictureUrl(server, CLAIM_PATH));
      const { durationMs } = await timeIt(() => drainTasks());

      assert.ok(durationMs >= PICTURE_TIMEOUT_MS - TIMER_SLACK_MS && durationMs < PICTURE_TIMEOUT_MS + LATE_FAILURE_MS - TIMER_SLACK_MS, `${durationMs} ms`);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(readPaths(server), [RESIZED_PATH, CLAIM_PATH]);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.PENDING, 1, TIMEOUT_ERROR]]);
      assert.deepEqual(await listAdded(), []);
    });
  });

  // The queue is held by work that runs one after another: busy before the drain and after it, it was busy throughout.
  describe('a busy image queue', () => {
    test('puts the task back while the queue has work, before any fetch: the copy waits behind no upload', async (t) => {
      const watch = watchLog();
      const listAdded = await watchRoot();
      const server = await createPictureServer(t, answerPicture);
      const userId = await signInWithPicture(toPictureUrl(server));
      const decodes = holdImageQueue();

      t.after(() => Promise.allSettled(decodes));
      assert.equal(isImageQueueIdle(), false);

      await drainTasks();

      const isHeld = !isImageQueueIdle();

      await Promise.all(decodes);

      assert.ok(isHeld, 'The queue ran dry before the drain had ended: hold it with more work');
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.PENDING, 1, BUSY_ERROR]]);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(server.requests, []);
      assert.deepEqual(watch(NOT_COPIED_MESSAGE), []);
      assert.deepEqual(await listAdded(), []);
    });

    test('puts the task back when the queue has taken work while the picture came', async (t) => {
      const listAdded = await watchRoot();
      const held = { decodes: [] };
      const server = await createPictureServer(t, (request, response) => {
        held.decodes = holdImageQueue();
        answerPicture(request, response);
      });

      t.after(() => Promise.allSettled(held.decodes));

      const userId = await signInWithPicture(toPictureUrl(server));

      await drainTasks();

      const isHeld = !isImageQueueIdle();

      await Promise.all(held.decodes);

      assert.ok(isHeld, 'The queue ran dry before the drain had ended: hold it with more work');
      assert.equal(server.requests.length, 1);
      assert.deepEqual(await readOutcomes(userId), [[OUTBOX_STATUS.PENDING, 1, BUSY_ERROR]]);
      assert.equal(await readAvatarKey(userId), null);
      assert.deepEqual(await listAdded(), []);
    });
  });
});
