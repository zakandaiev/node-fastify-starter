import {
  authenticateApiKey,
  createApiKey,
  findKnownApiKeyId,
  listApiKeys,
  readApiKey,
  revokeApiKey,
  revokeUserApiKeys,
} from '#core/auth/api-key.js';
import { createContext, runInContext } from '#core/context/index.js';
import { DbError } from '#core/db/error.js';
import { withTransaction } from '#core/db/transaction.js';
import { createLogger } from '#core/logger/index.js';
import { HEADER } from '#enums/header.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import {
  createKeyDb,
  createKeyText,
  KEY_PREFIX,
  KEY_REGEXP,
  KEY_SECRET_LENGTH,
  toKeyBearer,
} from '#root/tests/helper/api-key.js';
import { rejectionOf, timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const CLOCK_START_MS = 1_000_000;
const MEMORY_TTL_MS = 2000;

const SHORT_READ_TIMEOUT = Object.freeze({ readTimeout: '0.2s' });

// Ten times the readTimeout above and far below the one of the config: the checks were let go by the deadline of the
// touch. A held answer that a regression never lets go of fails its test at HANG_TIMEOUT_MS instead of holding the run.
const LET_GO_MS = 2000;
const HANG_TIMEOUT_MS = 5000;

const UNAUTHENTICATED = Object.freeze({ name: 'AppError', code: 'AUTHENTICATION_ERROR', headers: { 'www-authenticate': 'Bearer' } });
const UNAVAILABLE = Object.freeze({ name: 'AppError', code: 'SERVICE_UNAVAILABLE_ERROR' });
const CONNECT_FAILURE = Object.freeze({ code: 'ECONNREFUSED', isConnectFailure: true });

const TOUCH_FAILED_MESSAGE = 'The time of the last use of an API key could not be written';

const SCOPES_MESSAGE = /requires scopes to be distinct action codes of the scope catalog in src\/enums\/scope\.js, at least one: no wildcard and no "\*"$/;

function openProcess({ apiKey, prefix, auth } = {}) {
  const sink = createLogSink();
  const config = createTestConfig({
    auth: { registryMemoryTtl: '2s', ...auth },
    apiKey: { ...apiKey, ...(prefix && { prefix }) },
    logger: { level: 'info', stream: sink.stream },
  });
  const stub = createKeyDb();
  const context = createContext({ config, log: createLogger(config.logger), db: stub.db });

  function run(fn) {
    return runInContext(context, fn);
  }

  return {
    sink,
    stub,
    context,
    run,
    check: (key) => run(() => authenticateApiKey({ headers: toKeyBearer(key) })),
    findId: (key) => run(() => findKnownApiKeyId({ headers: toKeyBearer(key) })),
    read: (headers) => run(() => readApiKey({ headers })),
  };
}

// The clock the memory of the keys goes by. Timers go by their own.
function mockClock(t) {
  const clock = { now: CLOCK_START_MS };

  t.mock.method(performance, 'now', () => clock.now);

  return clock;
}

// The check is held at a statement of the kind while the key is revoked: a request then is refused at once, and so are
// the check that read the row before the commit and a request past registryMemoryTtl, once that check comes back.
async function assertRevokedDuringCheck(t, { kind, isTouchDue = false, revoke }) {
  const clock = mockClock(t);
  const process = openProcess();
  const key = createKeyText();
  const owner = process.stub.addKey(key, { scopes: [SCOPE.USERS_READ], isTouchDue });
  const release = process.stub.hold(kind);
  const held = rejectionOf(process.check(key));

  await waitFor(() => process.stub.listKinds().includes(kind), `the ${kind} statement of the check`);
  await process.run(() => revoke(owner));
  await assert.rejects(process.check(key), UNAUTHENTICATED);

  clock.now += MEMORY_TTL_MS;

  const late = rejectionOf(process.check(key));

  release();

  const errors = await Promise.all([held, late]);

  errors.forEach((error) => assert.equal(error.code, UNAUTHENTICATED.code));
  assert.equal(process.findId(key), null);
}

describe('readApiKey', () => {
  test('takes a key of the prefix of the config and 43 letters and digits from the Bearer header, the scheme in any case', () => {
    const process = openProcess();
    const key = createKeyText();

    assert.match(key, KEY_REGEXP);
    assert.deepEqual([
      process.read(toKeyBearer(key)),
      process.read({ [HEADER.AUTHORIZATION]: `bearer ${key}` }),
      process.read({ [HEADER.AUTHORIZATION]: `BEARER \t${key} ` }),
    ], [key, key, key]);
  });

  test('gives null for any other token: a JWT, a key of another prefix, one character short or over, one outside letters and digits, no header, a key under another scheme, in a cookie or beside another token', () => {
    const process = openProcess();
    const key = createKeyText();
    const headers = {
      'a JWT': toKeyBearer('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'),
      'another prefix': toKeyBearer(createKeyText('acme_')),
      'the prefix in capitals': toKeyBearer(key.replace(KEY_PREFIX, KEY_PREFIX.toUpperCase())),
      'one character short': toKeyBearer(key.slice(0, -1)),
      'one character over': toKeyBearer(`${key}a`),
      'a hyphen inside': toKeyBearer(`${key.slice(0, -1)}-`),
      'an underscore inside': toKeyBearer(`${key.slice(0, -1)}_`),
      'the prefix alone': toKeyBearer(KEY_PREFIX),
      'the secret alone': toKeyBearer(key.slice(KEY_PREFIX.length)),
      'no header': {},
      'another scheme': { [HEADER.AUTHORIZATION]: `Token ${key}` },
      'a cookie': { [HEADER.COOKIE]: `accessToken=${key}` },
      'two tokens': { [HEADER.AUTHORIZATION]: `Bearer ${key} ${key}` },
    };

    Object.entries(headers).forEach(([name, header]) => assert.equal(process.read(header), null, name));
    assert.equal(key.length, KEY_PREFIX.length + KEY_SECRET_LENGTH);
  });

  test('reads the prefix the config names', () => {
    const process = openProcess({ prefix: 'acme_' });

    assert.equal(process.read(toKeyBearer(createKeyText())), null);
    assert.match(process.read(toKeyBearer(createKeyText('acme_'))), /^acme_/);
  });
});

describe('authenticateApiKey', () => {
  test('gives the user of the key with those codes of it their groups grant now, and the key with all its codes, frozen through', async () => {
    const process = openProcess();
    const key = createKeyText();
    const { id, userId } = process.stub.addKey(key, {
      scopes: [SCOPE.GROUPS_READ, SCOPE.USERS_MANAGE],
      granted: [SCOPE.GROUPS_ALL],
    });
    const checked = await process.check(key);

    assert.deepEqual(checked, {
      user: { id: userId, scopes: [SCOPE.GROUPS_READ] },
      apiKey: { id, scopes: [SCOPE.GROUPS_READ, SCOPE.USERS_MANAGE] },
    });
    assert.ok(isDeepFrozen(checked));
  });

  test('gives every code of the key to a user of full access, and none to one whose groups grant none of them', async () => {
    const process = openProcess();
    const [full, none] = [createKeyText(), createKeyText()];

    process.stub.addKey(full, { scopes: [SCOPE.USERS_READ, SCOPE.USERS_MANAGE], granted: [SCOPE_ALL] });
    process.stub.addKey(none, { scopes: [SCOPE.USERS_READ], granted: [SCOPE.GROUPS_ALL] });

    assert.deepEqual((await process.check(full)).user.scopes, [SCOPE.USERS_READ, SCOPE.USERS_MANAGE]);
    assert.deepEqual((await process.check(none)).user.scopes, []);
  });

  test('refuses a key the database gives no row for with 401 that names the Bearer scheme, and a request without a key with the same 401 before any statement', async () => {
    const process = openProcess();

    await assert.rejects(process.check(createKeyText()), UNAUTHENTICATED);
    await assert.rejects(process.run(() => authenticateApiKey({ headers: {} })), UNAUTHENTICATED);
    await assert.rejects(process.run(() => authenticateApiKey({ headers: toKeyBearer('garbage') })), UNAUTHENTICATED);
    assert.deepEqual(process.stub.listKinds(), ['key']);
  });

  test('asks the database once for the requests that come together, and not again within registryMemoryTtl from the start of the check; then once more', async (t) => {
    const clock = mockClock(t);
    const process = openProcess();
    const key = createKeyText();

    process.stub.addKey(key, { scopes: [SCOPE.USERS_READ] });

    const release = process.stub.hold();
    const checks = [process.check(key), process.check(key), process.check(key)];

    clock.now += MEMORY_TTL_MS / 2;
    release();
    await Promise.all(checks);

    assert.deepEqual(process.stub.listKinds(), ['key', 'grants']);

    clock.now += MEMORY_TTL_MS / 2 - 1;
    await process.check(key);

    assert.deepEqual(process.stub.listKinds(), ['key', 'grants']);

    clock.now += 1;
    await process.check(key);

    assert.deepEqual(process.stub.listKinds(), ['key', 'grants', 'key', 'grants']);
  });

  test('narrows the key to what the groups of its user grant at the next check, and widens it back no further than its codes', async (t) => {
    const clock = mockClock(t);
    const process = openProcess();
    const key = createKeyText();
    const { userId } = process.stub.addKey(key, { scopes: [SCOPE.GROUPS_MANAGE, SCOPE.USERS_READ], granted: [SCOPE_ALL] });

    assert.deepEqual((await process.check(key)).user.scopes, [SCOPE.GROUPS_MANAGE, SCOPE.USERS_READ]);

    process.stub.grant(userId, [SCOPE.USERS_ALL]);

    assert.deepEqual((await process.check(key)).user.scopes, [SCOPE.GROUPS_MANAGE, SCOPE.USERS_READ]);

    clock.now += MEMORY_TTL_MS;

    assert.deepEqual((await process.check(key)).user.scopes, [SCOPE.USERS_READ]);
  });

  test('drops a key the database has no more from the memory at its next check: the limiter counts it by the address again', async (t) => {
    const clock = mockClock(t);
    const process = openProcess();
    const key = createKeyText();
    const { id } = process.stub.addKey(key, { scopes: [SCOPE.USERS_READ] });

    await process.check(key);

    assert.equal(process.findId(key), id);

    process.stub.removeKey(key);
    clock.now += MEMORY_TTL_MS;

    await assert.rejects(process.check(key), UNAUTHENTICATED);
    assert.equal(process.findId(key), null);
  });

  test('writes the time of the last use only when the database says it is due, by its own clock; a write that fails is a warning, and the key still works', async (t) => {
    const clock = mockClock(t);
    const process = openProcess();
    const [due, fresh] = [createKeyText(), createKeyText()];
    const { id } = process.stub.addKey(due, { scopes: [SCOPE.USERS_READ], isTouchDue: true });

    process.stub.addKey(fresh, { scopes: [SCOPE.USERS_READ] });
    await process.check(due);
    await process.check(fresh);

    const { signal, ...touch } = process.stub.questions[2];

    assert.deepEqual(process.stub.listKinds(), ['key', 'grants', 'touch', 'key', 'grants']);
    assert.deepEqual(touch, {
      kind: 'touch', id, touchMicroseconds: 3_600_000_000, isTimeLimited: false,
    });
    assert.ok(signal instanceof AbortSignal);

    process.stub.state.touchFailure = new DbError('Lock wait timeout exceeded', { code: 'ER_LOCK_WAIT_TIMEOUT' });
    clock.now += MEMORY_TTL_MS;

    assert.equal((await process.check(due)).apiKey.id, id);

    const [warning] = findLogLines(process.sink, TOUCH_FAILED_MESSAGE);

    assert.equal(warning.level, LOG_LEVEL.WARN);
    assert.equal(warning.err.code, 'ER_LOCK_WAIT_TIMEOUT');
  });

  test('waits for a touch that never answers no longer than readTimeout: every request of the key goes on, and one warning tells of the deadline', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const process = openProcess({ auth: SHORT_READ_TIMEOUT });
    const key = createKeyText();
    const { id } = process.stub.addKey(key, { scopes: [SCOPE.USERS_READ], isTouchDue: true });
    const release = process.stub.hold('touch');

    t.after(release);

    const { result: checked, durationMs } = await timeIt(() => Promise.all([process.check(key), process.check(key)]));
    const warnings = findLogLines(process.sink, TOUCH_FAILED_MESSAGE);

    assert.deepEqual(checked.map((entry) => entry.apiKey.id), [id, id]);
    assert.ok(durationMs < LET_GO_MS, `The checks took ${durationMs} ms`);
    assert.deepEqual(warnings.map((line) => [line.level, line.err.name]), [[LOG_LEVEL.WARN, 'TimeoutError']]);
    assert.deepEqual(process.stub.listKinds(), ['key', 'grants', 'touch']);
  });

  test('refuses a key revoked by revokeUserApiKeys() while its check waited for the grants, also past registryMemoryTtl: the check that read the row before the commit writes the key back to nobody', async (t) => {
    await assertRevokedDuringCheck(t, {
      kind: 'grants',
      revoke: ({ userId }) => withTransaction(() => revokeUserApiKeys(userId, { actorId: uuidv7() })),
    });
  });

  test('refuses a key revoked by revokeApiKey() while its check waited for the touch, also past registryMemoryTtl: the check that read the row before the commit writes the key back to nobody', async (t) => {
    await assertRevokedDuringCheck(t, {
      kind: 'touch',
      isTouchDue: true,
      revoke: ({ id, userId }) => revokeApiKey({ id, userId }),
    });
  });

  test('answers 503 while the database is away, to everybody who waits for the check, and remembers nothing', async () => {
    const process = openProcess();
    const key = createKeyText();

    process.stub.addKey(key, { scopes: [SCOPE.USERS_READ] });
    process.stub.state.failure = new DbError('away', CONNECT_FAILURE);

    const failures = await Promise.all([rejectionOf(process.check(key)), rejectionOf(process.check(key))]);

    failures.forEach((error) => assert.equal(error.code, UNAVAILABLE.code));
    assert.equal(failures[0], failures[1]);
    assert.equal(process.findId(key), null);

    process.stub.state.failure = null;

    assert.equal((await process.check(key)).apiKey.scopes.length, 1);
  });

  test('refuses to run inside withTransaction(): it judges by what is committed', async () => {
    const process = openProcess();
    const key = createKeyText();

    process.stub.addKey(key, { scopes: [SCOPE.USERS_READ] });

    await assert.rejects(
      process.run(() => withTransaction(() => authenticateApiKey({ headers: toKeyBearer(key) }))),
      { name: 'Error', message: 'authenticateApiKey(request) judges by what is committed: it runs outside withTransaction()' },
    );
    assert.deepEqual(process.stub.listKinds(), []);
  });

  test('keeps the memory of each app apart: a key one has checked is unknown to another of the same process', async () => {
    const [first, second] = [openProcess(), openProcess()];
    const key = createKeyText();
    const { id } = first.stub.addKey(key, { scopes: [SCOPE.USERS_READ] });

    await first.check(key);

    assert.deepEqual([first.findId(key), second.findId(key)], [id, null]);
  });
});

describe('findKnownApiKeyId', () => {
  test('gives the id of a key this process has checked, by its memory alone, for config.apiKey.memoryTtl, and null for any other token', async (t) => {
    const clock = mockClock(t);
    const process = openProcess();
    const [checked, unchecked] = [createKeyText(), createKeyText()];
    const { id } = process.stub.addKey(checked, { scopes: [SCOPE.USERS_READ] });

    process.stub.addKey(unchecked, { scopes: [SCOPE.USERS_READ] });
    await process.check(checked);

    assert.deepEqual([process.findId(checked), process.findId(unchecked), process.run(() => findKnownApiKeyId({ headers: {} }))], [id, null, null]);

    clock.now += MEMORY_TTL_MS * 10;

    assert.equal(process.findId(checked), id);

    clock.now += 3_600_000;

    assert.equal(process.findId(checked), null);
    assert.deepEqual(process.stub.listKinds(), ['key', 'grants']);
  });

  test('requires the redis or the db of a context for a key: what the process knows is kept for them', () => {
    const config = createTestConfig();
    const context = createContext({ config, log: createLogger(config.logger) });

    assert.equal(runInContext(context, () => findKnownApiKeyId({ headers: {} })), null);
    assert.throws(() => runInContext(context, () => findKnownApiKeyId({ headers: toKeyBearer(createKeyText()) })), { name: 'TypeError', message: /requires the redis or the db/ });
  });
});

describe('createApiKey, listApiKeys, revokeApiKey and revokeUserApiKeys: their calls', () => {
  test('createApiKey refuses with a TypeError a user that is no UUID, a name that is no text, and scopes that are no list of distinct actions of the catalog, before any statement', async () => {
    const process = openProcess();
    const valid = { userId: uuidv7(), name: 'Import', scopes: [SCOPE.USERS_READ] };
    const calls = [
      [{ ...valid, userId: 'user-1' }, /requires the UUID of a user/],
      [{ ...valid, name: '' }, /requires the name of the key, a non-empty string$/],
      [{ ...valid, name: 42 }, /requires the name of the key, a non-empty string$/],
      ...[undefined, [], [SCOPE.USERS_ALL], [SCOPE_ALL], ['users:write'], [SCOPE.USERS_READ, SCOPE.USERS_READ], SCOPE.USERS_READ].map((scopes) => [{ ...valid, scopes }, SCOPES_MESSAGE]),
    ];

    await Promise.all(calls.map(async ([call, message]) => {
      await assert.rejects(process.run(() => createApiKey(call)), { name: 'TypeError', message }, inspect(call));
    }));
    assert.deepEqual(process.stub.questions, []);
  });

  test('listApiKeys and revokeApiKey refuse ids that are no UUIDs, and revokeUserApiKeys an actor that is none and a call outside withTransaction(), before any statement', async () => {
    const process = openProcess();

    await assert.rejects(process.run(() => listApiKeys('user-1')), TypeError);
    await assert.rejects(process.run(() => revokeApiKey({ id: 'key-1', userId: uuidv7() })), TypeError);
    await assert.rejects(process.run(() => revokeApiKey({ id: uuidv7(), userId: null })), TypeError);
    await assert.rejects(process.run(() => revokeUserApiKeys(uuidv7(), { actorId: null })), TypeError);
    await assert.rejects(
      process.run(() => revokeUserApiKeys(uuidv7(), { actorId: uuidv7() })),
      { name: 'Error', message: 'revokeUserApiKeys(userId, { actorId, request }) runs inside withTransaction(), with the action it belongs to' },
    );
    assert.deepEqual(process.stub.questions, []);
  });
});
