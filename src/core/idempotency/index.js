import { readRouteName } from '#core/alert/message.js';
import { runOutsideContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { isClientErrorStatus, isSuccessStatus } from '#core/http/index.js';
import { REDIS_FAILURE, runRedisSafely } from '#core/redis/index.js';
import { createEnvelope } from '#core/response/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { RESPONSE_STATUS } from '#enums/response-status.js';
import { assertDurations, convertStringToMs, convertStringToWholeSeconds } from '#utils/date.js';
import { objectHash, sha256 } from '#utils/hash.js';
import { isHeaderToken } from '#utils/header.js';
import { readLru, writeLru } from '#utils/lru.js';
import { omit } from '#utils/object.js';
import {
  isFunction,
  isNonEmptyString,
  isObject,
  isPositiveInteger,
  parseJsonObject,
} from '#utils/type.js';

export const IDEMPOTENCY_KEY = Symbol('idempotency key');
export const IDEMPOTENCY_CLAIM = Symbol('idempotency claim');

const NAMESPACE = 'idempotency:';
const KEY_SEPARATOR = ':';
const KEY_DIGEST = 'base64url';

const TTL_UNIT = 'PX';
const ONLY_IF_ABSENT = 'NX';
const OLD_VALUE = 'GET';
const SCRIPT_KEY_COUNT = 1;
const STORED = 1;

// PX takes no less.
const SHORTEST_TTL_MS = 1;

const DURATION_KEYS = Object.freeze(['ttl', 'lease', 'retryAfter']);
const COUNT_KEYS = Object.freeze(['keyMaxLength', 'answerMaxBytes', 'memoryMaxEntries']);

// A transaction with retry runs its second attempt under a deadline of its own.
const LEASE_TRANSACTIONS = 2;

// They ask the client to come back, signed in again or later: its retry must run, not meet the same refusal.
const RETRIED_STATUSES = Object.freeze([HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.TOO_MANY_REQUESTS]);

const ENVELOPE_STATUSES = Object.freeze(Object.values(RESPONSE_STATUS));

// What createEnvelope writes again for the request that replays an answer.
const ENVELOPE_OWN_KEYS = Object.freeze(['status', 'meta']);

// The answer takes the place of the lock of its run, of a key that is gone, or of itself sent again after its reply was
// lost: a lease that ran out with nobody behind it still leaves the answer. What another run holds stays.
const STORE_SCRIPT = `local current = redis.call('GET', KEYS[1])
if current == false or current == ARGV[1] or current == ARGV[2] then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return 1
end
return 0`;

const RELEASE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

const CLAIM_FAILED_MESSAGE = 'Idempotency key could not be claimed in Redis: the process holds it';
const STORE_FAILED_MESSAGE = 'Idempotent answer could not be stored in Redis: the process keeps it, and sends it again once Redis answers';
const RELEASE_FAILED_MESSAGE = 'Idempotency key could not be released in Redis: the process sends the release again once Redis answers';
const UNREADABLE_MESSAGE = 'Idempotency record is unreadable: the request runs unguarded';
const TAKEN_MESSAGE = 'Idempotency key was held by another run at the outcome: the request may have run twice';
const UNKEPT_MESSAGE = 'Idempotent answer was not kept: it is no envelope or larger than config.idempotency.answerMaxBytes, and its retry runs again';
const PAST_SEND_MESSAGE = 'Idempotent answer went out past onSend and was not kept: its retry runs again';
const OUTCOME_FAILED_MESSAGE = 'Idempotent outcome could not be kept';
const REPLAYED_MESSAGE = 'Idempotent request replayed';

function assertSection(idempotencyConfig) {
  assertDurations(idempotencyConfig, DURATION_KEYS, 'config.idempotency');

  if (!COUNT_KEYS.every((key) => isPositiveInteger(idempotencyConfig[key]))) {
    throw new TypeError(`config.idempotency requires ${COUNT_KEYS.join(', ')} to be positive integers`);
  }

  return true;
}

export function assertIdempotencyConfig(idempotencyConfig, dbConfig) {
  if (!isObject(idempotencyConfig) || !isObject(dbConfig)) {
    throw new TypeError('assertIdempotencyConfig(idempotencyConfig, dbConfig) requires the idempotency and the db sections of the config');
  }

  assertSection(idempotencyConfig);

  if (convertStringToMs(idempotencyConfig.lease) <= LEASE_TRANSACTIONS * convertStringToMs(dbConfig.transactionTimeout)) {
    throw new TypeError('config.idempotency requires lease to be above twice db.transactionTimeout: a transaction with retry runs its second attempt under a deadline of its own, and a retry that claims the key meanwhile runs the request again');
  }

  return true;
}

// No key is no guard: the route runs as it would without one.
export function readIdempotencyKey(headers, maxLength) {
  if (!isPositiveInteger(maxLength)) {
    throw new TypeError('readIdempotencyKey(headers, maxLength) requires the ceiling of a key, a positive integer');
  }

  const key = headers?.[HEADER.IDEMPOTENCY_KEY];

  if (key === undefined) {
    return null;
  }

  if (!isHeaderToken(key) || key.length > maxLength) {
    throw new AppError(ERROR_CODE.BAD_REQUEST_ERROR, { cause: { header: HEADER.IDEMPOTENCY_KEY, maxLength } });
  }

  return key;
}

// One record for a user and a key on every route: the route is in the fingerprint, so a key of another request is told
// apart from a retry.
function toRecordKey(userId, key) {
  return `${NAMESPACE}${userId}${KEY_SEPARATOR}${sha256(key, KEY_DIGEST)}`;
}

// What the handler reads, validated: the fields the schema drops are gone, its defaults are in, the order of keys counts
// for nothing.
function fingerprintRequest(request) {
  const { params, query, body } = request;

  return objectHash({
    route: readRouteName(request),
    params,
    query,
    body,
  });
}

function isKeptStatus(statusCode) {
  return isSuccessStatus(statusCode) || (isClientErrorStatus(statusCode) && !RETRIED_STATUSES.includes(statusCode));
}

// A lock has no status: its run has not answered yet.
function readRecord(text) {
  const record = parseJsonObject(text);

  if (!isNonEmptyString(record?.requestId) || !isNonEmptyString(record.fingerprint)) {
    return null;
  }

  if (record.statusCode === undefined) {
    return record;
  }

  return isKeptStatus(record.statusCode) && (record.envelope === null || isObject(record.envelope))
    ? record
    : null;
}

function readMemory(state, recordKey) {
  return readLru(state.memory, recordKey, performance.now());
}

function holdInMemory(state, recordKey, text, ttlMs) {
  return writeLru(state.memory, recordKey, text, { until: performance.now() + ttlMs, maxEntries: state.memoryMaxEntries });
}

// What Redis did not take, one entry for each run, until the record it settles would have ended anyway.
function holdPending(state, claim, text, until) {
  return writeLru(state.pending, claim.lock, { claim, text, until }, { until, maxEntries: state.memoryMaxEntries });
}

async function sendRelease(state, claim, until = performance.now() + state.leaseMs) {
  const reply = await runRedisSafely(
    (client) => client.eval(RELEASE_SCRIPT, SCRIPT_KEY_COUNT, claim.recordKey, claim.lock),
    RELEASE_FAILED_MESSAGE,
    { redis: state.redis },
  );

  if (reply === REDIS_FAILURE) {
    holdPending(state, claim, null, until);

    return false;
  }

  return true;
}

// A store sent again keeps what is left of its ttl. The answer of a run that lost its key is no longer replayed by its
// process: every other one replays the answer Redis kept.
async function sendStore(state, claim, text, until = performance.now() + state.ttlMs) {
  const ttlMs = Math.max(SHORTEST_TTL_MS, Math.ceil(until - performance.now()));
  const reply = await runRedisSafely(
    (client) => client.eval(STORE_SCRIPT, SCRIPT_KEY_COUNT, claim.recordKey, claim.lock, text, ttlMs),
    STORE_FAILED_MESSAGE,
    { redis: state.redis },
  );

  if (reply === REDIS_FAILURE) {
    holdPending(state, claim, text, until);

    return false;
  }

  if (reply !== STORED) {
    claim.log.error({ idempotency: { route: claim.route } }, TAKEN_MESSAGE);

    if (readMemory(state, claim.recordKey) === text) {
      state.memory.delete(claim.recordKey);
    }
  }

  return reply === STORED;
}

// Releases are sent first and stores at once behind them, on the one connection in that order: the lock of an older run
// of a key goes before the answer of a newer one meets it, with no gap another process could claim the key in.
async function sendPending(state) {
  const now = performance.now();
  const entries = [...state.pending.keys()]
    .map((lock) => readLru(state.pending, lock, now))
    .filter((entry) => entry !== undefined);

  state.pending.clear();

  const releases = entries.filter(({ text }) => text === null).map(({ claim, until }) => sendRelease(state, claim, until));
  const stores = entries.filter(({ text }) => text !== null).map(({ claim, text, until }) => sendStore(state, claim, text, until));

  await Promise.all([...releases, ...stores]);

  return true;
}

async function sendPendingOnce(state) {
  try {
    return await sendPending(state);
  } finally {
    state.resending = null;
  }
}

// One resend at a time, on every claim and on the next ready: an error reply, such as OOM, keeps the connection up, so no
// ready follows it, and a retry of the key itself is answered from memory. Outside the request: its lines are no
// request's.
function resendPending(state) {
  if (state.resending === null && state.pending.size > 0) {
    state.resending = runOutsideContext(() => sendPendingOnce(state));
  }

  return state.resending;
}

// Memory first: a process sees its own runs and answers while Redis is away, and what it held then once Redis is back. A
// claim whose reply was lost may have landed in Redis all the same: the outcome settles it there too. What waits for
// Redis goes before the claim, so the lock of a run that has ended is gone when the claim meets the key.
async function findOrClaim(state, recordKey, lock) {
  resendPending(state);

  const held = readMemory(state, recordKey);

  if (held !== undefined) {
    return held;
  }

  const reply = await runRedisSafely(
    (client) => client.set(recordKey, lock, TTL_UNIT, state.leaseMs, ONLY_IF_ABSENT, OLD_VALUE),
    CLAIM_FAILED_MESSAGE,
    { redis: state.redis },
  );

  // Read again after the wait: a request of this process may have claimed the key meanwhile.
  const found = reply === REDIS_FAILURE
    ? readMemory(state, recordKey) ?? null
    : reply;

  if (found === null) {
    holdInMemory(state, recordKey, lock, state.leaseMs);
  }

  return found;
}

// The envelope is written again for the request that replays it: its meta.requestId is that of the retry, as its
// X-Request-Id is. No body is that of a 204.
function toReplay(record, requestId) {
  return {
    statusCode: record.statusCode,
    body: record.envelope === null
      ? null
      : JSON.stringify(createEnvelope({ ...record.envelope, requestId })),
  };
}

function judgeRecord(state, request, text, fingerprint) {
  const record = readRecord(text);

  if (record === null) {
    request.log.error({ idempotency: { route: readRouteName(request) } }, UNREADABLE_MESSAGE);

    return null;
  }

  const cause = { firstRequestId: record.requestId };

  if (record.fingerprint !== fingerprint) {
    throw new AppError(ERROR_CODE.IDEMPOTENCY_KEY_REUSED, { cause });
  }

  if (record.statusCode === undefined) {
    throw new AppError(ERROR_CODE.REQUEST_IN_PROGRESS, { headers: { [HEADER.RETRY_AFTER]: state.retryAfter }, cause });
  }

  request.log.info({ idempotency: cause }, REPLAYED_MESSAGE);

  return toReplay(record, request.id);
}

// Read once, before the body and the schema of the headers, which may drop a header it does not name.
function checkKey(state, request) {
  request[IDEMPOTENCY_KEY] = readIdempotencyKey(request.headers, state.keyMaxLength);

  return request[IDEMPOTENCY_KEY];
}

// The answer to replay, or null for a request the handler runs: one without a key, one that has just claimed its key, one
// whose record nobody can read. A run of the same request that still holds the key, and a key of another request, throw.
async function claimRequest(state, request) {
  const key = request[IDEMPOTENCY_KEY] ?? null;

  if (key === null) {
    return null;
  }

  const recordKey = toRecordKey(request.user.id, key);
  const fingerprint = fingerprintRequest(request);
  const lock = JSON.stringify({ requestId: request.id, fingerprint });
  const found = await findOrClaim(state, recordKey, lock);

  if (found !== null) {
    return judgeRecord(state, request, found, fingerprint);
  }

  request[IDEMPOTENCY_CLAIM] = {
    recordKey,
    lock,
    requestId: request.id,
    fingerprint,
    route: readRouteName(request),
    log: request.log,
    isSettled: false,
  };

  return null;
}

// The envelope the route sent, without what a replay writes again; { envelope: null } for no body, null for what is no
// envelope.
function readEnvelope(payload) {
  if (payload === undefined || payload === null) {
    return { envelope: null };
  }

  const envelope = parseJsonObject(payload);

  return ENVELOPE_STATUSES.includes(envelope?.status)
    ? { envelope: omit(envelope, ENVELOPE_OWN_KEYS) }
    : null;
}

function toAnswerText(state, claim, statusCode, payload) {
  const read = readEnvelope(payload);

  if (read === null) {
    return null;
  }

  const text = JSON.stringify({
    requestId: claim.requestId,
    fingerprint: claim.fingerprint,
    statusCode,
    envelope: read.envelope,
  });

  return Buffer.byteLength(text) > state.answerMaxBytes
    ? null
    : text;
}

function releaseClaim(state, claim) {
  if (readMemory(state, claim.recordKey) === claim.lock) {
    state.memory.delete(claim.recordKey);
  }

  return sendRelease(state, claim);
}

// Held in memory before anything is awaited, so a retry to this process finds the answer as soon as the client has it,
// unless memory holds a newer run of the key.
function storeAnswer(state, claim, text) {
  const held = readMemory(state, claim.recordKey);

  if (held === undefined || held === claim.lock) {
    holdInMemory(state, claim.recordKey, text, state.ttlMs);
  }

  return sendStore(state, claim, text);
}

// Nobody awaits it, so it never rejects: a rejection that nobody holds stops the process.
async function keepOutcome(state, claim, { statusCode, payload }) {
  try {
    if (!isKeptStatus(statusCode)) {
      return await releaseClaim(state, claim);
    }

    const text = toAnswerText(state, claim, statusCode, payload);

    if (text === null) {
      claim.log.warn({ idempotency: { route: claim.route, statusCode } }, UNKEPT_MESSAGE);

      return await releaseClaim(state, claim);
    }

    return await storeAnswer(state, claim, text);
  } catch (err) {
    claim.log.error({ err }, OUTCOME_FAILED_MESSAGE);

    return false;
  }
}

function takeClaim(request) {
  const claim = request[IDEMPOTENCY_CLAIM] ?? null;

  if (claim === null || claim.isSettled) {
    return null;
  }

  claim.isSettled = true;

  return claim;
}

// For every answer of the route, the first one counts. The answer does not wait for Redis: while it waits, a handler that
// answered without returning the reply would answer a second time.
function settleRequest(state, request, statusCode, payload) {
  const claim = takeClaim(request);

  if (claim === null) {
    return false;
  }

  keepOutcome(state, claim, { statusCode, payload });

  return true;
}

// For an answer that went past onSend: the raw fallback of the error handler, a hijacked reply.
function releaseRequest(state, request) {
  const claim = takeClaim(request);

  if (claim === null) {
    return false;
  }

  claim.log.warn({ idempotency: { route: claim.route } }, PAST_SEND_MESSAGE);
  keepOutcome(state, claim, { statusCode: null });

  return true;
}

export function createIdempotencyGuard({ config, redis = null } = {}) {
  if (!isObject(config) || (redis !== null && !isFunction(redis?.isReady))) {
    throw new TypeError('createIdempotencyGuard({ config, redis }) requires config.idempotency and a client of createRedis(), or null for none');
  }

  assertSection(config);

  const state = {
    redis,
    memory: new Map(),
    pending: new Map(),
    resending: null,
    ttlMs: convertStringToMs(config.ttl),
    leaseMs: convertStringToMs(config.lease),
    retryAfter: String(convertStringToWholeSeconds(config.retryAfter)),
    keyMaxLength: config.keyMaxLength,
    answerMaxBytes: config.answerMaxBytes,
    memoryMaxEntries: config.memoryMaxEntries,
  };

  redis?.watchState({ onDown: () => false, onUp: () => resendPending(state) });

  return Object.freeze({
    checkKey: checkKey.bind(null, state),
    claim: claimRequest.bind(null, state),
    settle: settleRequest.bind(null, state),
    release: releaseRequest.bind(null, state),
  });
}
