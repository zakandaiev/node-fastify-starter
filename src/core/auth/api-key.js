import { writeAudit } from '#core/audit/index.js';
import { ACCOUNT_CHANNELS } from '#core/auth/account.js';
import { AUTH_CHALLENGE, authenticate } from '#core/auth/authenticate.js';
import { readInTime } from '#core/auth/read.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount, lockUsers } from '#core/auth/user.js';
import { isEveryScopeGranted, readGrantedScopes } from '#core/authz/match.js';
import { readUserScopes } from '#core/authz/scope.js';
import { getContext } from '#core/context/index.js';
import { createAppMemory } from '#core/context/memory.js';
import { createQuery } from '#core/db/query.js';
import { afterCommit, isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { notify } from '#core/notification/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { SCOPE_ACTION_CODES } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import { groupBy, unique } from '#utils/array.js';
import { mapSeries, singleFlight, withTimeout } from '#utils/async.js';
import {
  assertDurations,
  convertStringToMicroseconds,
  convertStringToMs,
  toUtcIso,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { readBearerToken } from '#utils/header.js';
import { assertUuid, uuidv7 } from '#utils/id.js';
import { readLru, writeLru } from '#utils/lru.js';
import { freezeDeep } from '#utils/object.js';
import { ALPHABET, randomString } from '#utils/random.js';
import {
  isNonEmptyArray,
  isNonEmptyString,
  isObject,
  isPositiveInteger,
  isString,
} from '#utils/type.js';

// 43 letters and digits carry about 256 bits, and a double click selects the whole key.
const SECRET_LENGTH = 43;
const SECRET_REGEXP = new RegExp(`^[A-Za-z0-9]{${SECRET_LENGTH}}$`);
const PREFIX_REGEXP = /^[a-z][a-z0-9]{1,15}_$/;

const DURATION_KEYS = Object.freeze(['touchInterval', 'memoryTtl']);
const COUNT_KEYS = Object.freeze(['maxPerUser', 'memoryMaxEntries']);

const CREATED_KEY_PREFIX = 'api-key-created:';

const AUTHENTICATE_SIGNATURE = 'authenticateApiKey(request)';
const CREATE_SIGNATURE = 'createApiKey({ userId, name, scopes, request })';
const REVOKE_SIGNATURE = 'revokeApiKey({ id, userId, request })';
const REVOKE_ALL_SIGNATURE = 'revokeUserApiKeys(userId, { actorId, request })';

const TOUCH_FAILED_MESSAGE = 'The time of the last use of an API key could not be written';

// The flag tells by the clock of the database, as the touch judges it. A key of a user who is not active reads as none:
// a block written outside the API leaves its row.
const KEY_SQL = `
  SELECT k.id, k.user_id, s.scope,
    (k.last_used_at IS NULL OR k.last_used_at < CURRENT_TIMESTAMP(3) - INTERVAL :touchMicroseconds MICROSECOND) AS is_touch_due
  FROM api_keys k
  JOIN users u ON u.id = k.user_id
  LEFT JOIN api_key_scopes s ON s.api_key_id = k.id
  WHERE k.key_hash = :keyHash AND u.status = :status
  ORDER BY s.scope
`;

// Of two processes that touch a key at once, one writes.
const TOUCH_SQL = `
  UPDATE api_keys FORCE INDEX (PRIMARY)
  SET last_used_at = CURRENT_TIMESTAMP(3)
  WHERE id = :id AND (last_used_at IS NULL OR last_used_at < CURRENT_TIMESTAMP(3) - INTERVAL :touchMicroseconds MICROSECOND)
`;

const COUNT_SQL = 'SELECT COUNT(*) AS total FROM api_keys WHERE user_id = :userId';
const INSERT_SQL = 'INSERT INTO api_keys (id, user_id, name, key_hash) VALUES (:id, :userId, :name, :keyHash) RETURNING created_at';
const INSERT_SCOPE_SQL = 'INSERT INTO api_key_scopes (api_key_id, scope) VALUES (:apiKeyId, :scope)';

const LIST_SQL = `
  SELECT k.id, k.name, k.last_used_at, k.created_at, s.scope
  FROM api_keys k
  LEFT JOIN api_key_scopes s ON s.api_key_id = k.id
  WHERE k.user_id = :userId
  ORDER BY k.created_at DESC, k.id DESC, s.scope
`;

const REVOKE_SQL = 'DELETE FROM api_keys FORCE INDEX (PRIMARY) WHERE id = :id AND user_id = :userId RETURNING key_hash, name';

// Without the index named, the server may read a small table whole and lock the keys of everyone with it.
const REVOKE_ALL_SQL = 'DELETE FROM api_keys FORCE INDEX (idx_api_keys_user) WHERE user_id = :userId RETURNING id, key_hash, name';

// A checked key stays memoryTtl, for the limiter, and lets a request in only while its check is fresh. A revoked one is
// marked as long, in a map of its own: a check that read its row before the revocation committed may answer seconds
// later, and must not write the key back.
const { findMemory } = createAppMemory(() => ({
  checked: new Map(),
  revoked: new Map(),
  flights: singleFlight(),
}));

// At the start of the auth plugin: a prefix a secret scanner has no rule for would hide the leak of a key.
export function assertApiKeyConfig(apiKeyConfig) {
  if (!isObject(apiKeyConfig)) {
    throw new TypeError('assertApiKeyConfig(apiKeyConfig) requires the apiKey section of the config');
  }

  if (!isString(apiKeyConfig.prefix) || !PREFIX_REGEXP.test(apiKeyConfig.prefix)) {
    throw new TypeError('config.apiKey requires prefix to be a lower-case letter, 1 to 15 lower-case letters and digits, and "_", such as "nfs_": a secret scanner finds a key by it');
  }

  if (!COUNT_KEYS.every((key) => isPositiveInteger(apiKeyConfig[key]))) {
    throw new TypeError(`config.apiKey requires ${COUNT_KEYS.join(', ')} to be positive integers`);
  }

  return assertDurations(apiKeyConfig, DURATION_KEYS, 'config.apiKey');
}

function isApiKeyForm(token, prefix) {
  return isString(token) && token.startsWith(prefix) && SECRET_REGEXP.test(token.slice(prefix.length));
}

// A key rides in the Bearer header alone, never in a cookie. A JWT always holds dots, so the form tells the two apart.
export function readApiKey(request) {
  const token = readBearerToken(request?.headers?.[HEADER.AUTHORIZATION]);

  return isApiKeyForm(token, getContext().config.apiKey.prefix)
    ? token
    : null;
}

// For the limiter, which counts before any check: a key this process has checked, by its memory alone.
export function findKnownApiKeyId(request) {
  const key = readApiKey(request);

  if (key === null) {
    return null;
  }

  const { checked } = findMemory(getContext(), 'findKnownApiKeyId(request)');

  return readLru(checked, sha256(key), performance.now())?.keyId ?? null;
}

function isKnownRevoked(memory, keyHash) {
  return readLru(memory.revoked, keyHash, performance.now()) !== undefined;
}

// Counted from the start of the check, not from its answer: what it was told is that old.
function isFresh(entry, authConfig) {
  return performance.now() - entry.checkedAt < convertStringToMs(authConfig.registryMemoryTtl);
}

async function readKeyRows(keyHash, touchMicroseconds) {
  const binding = { keyHash, touchMicroseconds, status: USER_STATUS.ACTIVE };

  return (await createQuery(KEY_SQL, binding, { isTimeLimited: true }).execute()).fetchAll();
}

// The LEFT JOIN gives a key without a scope one row, its scope NULL.
function readRowScopes(rows) {
  return rows.map((row) => row.scope).filter((scope) => scope !== null);
}

// Every request of the key waits for its check, this write with it: one held by a lock of the row must not hold them all.
async function touchKey(keyId, touchMicroseconds) {
  const { config, log } = getContext();
  const binding = { id: keyId, touchMicroseconds };
  const timeoutMs = convertStringToMs(config.auth.readTimeout);

  try {
    await withTimeout((signal) => createQuery(TOUCH_SQL, binding, { signal }).execute(), timeoutMs);
  } catch (err) {
    log.warn({ err }, TOUCH_FAILED_MESSAGE);

    return false;
  }

  return true;
}

// A key that is gone leaves the memory too: the limiter would go on counting its requests under the key.
async function checkKey(memory, keyHash, apiKeyConfig) {
  const checkedAt = performance.now();
  const touchMicroseconds = convertStringToMicroseconds(apiKeyConfig.touchInterval);
  const rows = await readInTime(() => readKeyRows(keyHash, touchMicroseconds));

  if (!rows.length) {
    memory.checked.delete(keyHash);

    return null;
  }

  const [{ id: keyId, userId, isTouchDue }] = rows;
  const scopes = readRowScopes(rows);
  const granted = await readInTime(() => readUserScopes(userId));

  if (isTouchDue) {
    await touchKey(keyId, touchMicroseconds);
  }

  if (isKnownRevoked(memory, keyHash)) {
    return null;
  }

  const entry = freezeDeep({
    keyId,
    userId,
    scopes,
    effective: readGrantedScopes(granted, scopes),
    checkedAt,
  });

  writeLru(memory.checked, keyHash, entry, {
    until: checkedAt + convertStringToMs(apiKeyConfig.memoryTtl),
    maxEntries: apiKeyConfig.memoryMaxEntries,
  });

  return entry;
}

// The memory of the process, then the database. The memory is asked again after the answer: a key revoked meanwhile is
// revoked, whatever the answer was.
async function readCheckedKey(memory, keyHash, config) {
  if (isKnownRevoked(memory, keyHash)) {
    return null;
  }

  const known = readLru(memory.checked, keyHash, performance.now());

  if (known !== undefined && isFresh(known, config.auth)) {
    return known;
  }

  const entry = await memory.flights(keyHash, () => checkKey(memory, keyHash, config.apiKey));

  return entry === null || isKnownRevoked(memory, keyHash)
    ? null
    : entry;
}

export async function authenticateApiKey(request) {
  if (isInTransaction()) {
    throw new Error(`${AUTHENTICATE_SIGNATURE} judges by what is committed: it runs outside withTransaction()`);
  }

  const key = readApiKey(request);

  if (key === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, AUTH_CHALLENGE);
  }

  const context = getContext();
  const entry = await readCheckedKey(findMemory(context, AUTHENTICATE_SIGNATURE), sha256(key), context.config);

  if (entry === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, AUTH_CHALLENGE);
  }

  return freezeDeep({
    user: { id: entry.userId, scopes: entry.effective },
    apiKey: { id: entry.keyId, scopes: entry.scopes },
  });
}

// The hook of a route that takes a key: a key in the Bearer header goes the way of a key, anything else the way of a
// token. A request by a key has no session.
export async function authenticateKeyOrToken(request, reply) {
  if (readApiKey(request) === null) {
    return authenticate(request, reply);
  }

  const { user, apiKey } = await authenticateApiKey(request);

  request.user = user;
  request.session = null;
  request.apiKey = apiKey;
  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return true;
}

function rememberRevoked(memory, keyHashes, apiKeyConfig) {
  const until = performance.now() + convertStringToMs(apiKeyConfig.memoryTtl);

  keyHashes.forEach((keyHash) => {
    memory.checked.delete(keyHash);
    writeLru(memory.revoked, keyHash, true, { until, maxEntries: apiKeyConfig.memoryMaxEntries });
  });

  return true;
}

// No other process is told: each refuses the keys at its next check, within registryMemoryTtl.
async function forgetAfterCommit(keyHashes, signature) {
  if (!keyHashes.length) {
    return false;
  }

  const context = getContext();
  const memory = findMemory(context, signature);

  return afterCommit(() => rememberRevoked(memory, keyHashes, context.config.apiKey));
}

function assertKeyScopes(scopes, signature) {
  const isValid = isNonEmptyArray(scopes)
    && scopes.every((scope) => SCOPE_ACTION_CODES.includes(scope))
    && new Set(scopes).size === scopes.length;

  if (!isValid) {
    throw new TypeError(`${signature} requires scopes to be distinct action codes of the scope catalog in src/enums/scope.js, at least one: no wildcard and no "*"`);
  }
}

// What the groups of the user grant now: a key never holds more than its user.
async function assertHeldByOwner(userId, scopes) {
  if (!isEveryScopeGranted(await readUserScopes(userId), scopes)) {
    throw new AppError(ERROR_CODE.AUTHORIZATION_ERROR);
  }

  return true;
}

// Counted under the lock of the user: of two creates at once the second sees the first.
async function assertBelowLimit(userId, maxPerUser) {
  if ((await createQuery(COUNT_SQL, { userId }).execute()).fetchColumn() >= maxPerUser) {
    throw new AppError(ERROR_CODE.API_KEY_LIMIT);
  }

  return true;
}

async function insertKey({
  userId,
  name,
  scopes,
  request,
}) {
  const apiKeyConfig = getContext().config.apiKey;

  await lockAccount(userId);
  await assertHeldByOwner(userId, scopes);
  await assertBelowLimit(userId, apiKeyConfig.maxPerUser);

  const id = uuidv7();
  const key = `${apiKeyConfig.prefix}${randomString(SECRET_LENGTH, ALPHABET.ALPHANUMERIC)}`;
  const { createdAt } = (await createQuery(INSERT_SQL, {
    id,
    userId,
    name,
    keyHash: sha256(key),
  }).execute()).fetch();

  await mapSeries(scopes, (scope) => createQuery(INSERT_SCOPE_SQL, { apiKeyId: id, scope }).execute());
  await writeAudit({
    action: AUDIT_ACTION.API_KEY_CREATE,
    entityType: TABLE.API_KEYS,
    entityId: id,
    actorId: userId,
    meta: { name, scopes },
    request,
  });
  await notify({
    to: { userId },
    type: NOTIFICATION_TYPE.USER_API_KEY_CREATED,
    payload: { name, scopes, createdAt: toUtcIso(createdAt) },
    channels: ACCOUNT_CHANNELS,
    dedupKey: `${CREATED_KEY_PREFIX}${id}`,
  });

  return {
    key,
    apiKey: {
      id,
      name,
      scopes,
      lastUsedAt: null,
      createdAt,
    },
  };
}

// The key is in the result alone: the row keeps its SHA-256. A key acts for its user, so the user hears of a new one by
// every channel, as of a new way into the account.
export async function createApiKey({
  userId,
  name,
  scopes,
  request,
} = {}) {
  assertUuid(userId, CREATE_SIGNATURE, 'a user');

  if (!isNonEmptyString(name)) {
    throw new TypeError(`${CREATE_SIGNATURE} requires the name of the key, a non-empty string`);
  }

  assertKeyScopes(scopes, CREATE_SIGNATURE);

  return withTransaction(() => insertKey({
    userId,
    name,
    scopes: scopes.toSorted(),
    request,
  }), SESSION_TRANSACTION);
}

function toApiKeys(rows) {
  const byKey = groupBy(rows, 'id');

  return unique(rows, 'id').map(({
    id,
    name,
    lastUsedAt,
    createdAt,
  }) => ({
    id,
    name,
    scopes: readRowScopes(byKey[id]),
    lastUsedAt,
    createdAt,
  }));
}

export async function listApiKeys(userId) {
  assertUuid(userId, 'listApiKeys(userId)', 'a user');

  return toApiKeys((await createQuery(LIST_SQL, { userId }).execute()).fetchAll());
}

// The row of the user first, as every flow of a key locks it. A key of another user is as unknown as none.
async function deleteOwnKey({ id, userId, request }) {
  await lockUsers([userId]);

  const row = (await createQuery(REVOKE_SQL, { id, userId }).execute()).fetch();

  if (row === null) {
    throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
  }

  await writeAudit({
    action: AUDIT_ACTION.API_KEY_REVOKE,
    entityType: TABLE.API_KEYS,
    entityId: id,
    actorId: userId,
    meta: { name: row.name },
    request,
  });
  await forgetAfterCommit([row.keyHash], REVOKE_SIGNATURE);

  return true;
}

export async function revokeApiKey({ id, userId, request } = {}) {
  assertUuid(id, REVOKE_SIGNATURE, 'an API key');
  assertUuid(userId, REVOKE_SIGNATURE, 'a user');

  return withTransaction(() => deleteOwnKey({ id, userId, request }), SESSION_TRANSACTION);
}

// For a block, inside its transaction and under the lock of the user: an unblock must not bring back a key made while
// the account was in other hands. Each key gets a record of its own, its actor the manager.
export async function revokeUserApiKeys(userId, { actorId, request } = {}) {
  assertUuid(userId, REVOKE_ALL_SIGNATURE, 'a user');
  assertUuid(actorId, REVOKE_ALL_SIGNATURE, 'the actor');

  if (!isInTransaction()) {
    throw new Error(`${REVOKE_ALL_SIGNATURE} runs inside withTransaction(), with the action it belongs to`);
  }

  const rows = (await createQuery(REVOKE_ALL_SQL, { userId }).execute()).fetchAll();

  await mapSeries(rows, (row) => writeAudit({
    action: AUDIT_ACTION.API_KEY_REVOKE,
    entityType: TABLE.API_KEYS,
    entityId: row.id,
    actorId,
    meta: { name: row.name },
    request,
  }));
  await forgetAfterCommit(rows.map((row) => row.keyHash), REVOKE_ALL_SIGNATURE);

  return rows.length;
}
