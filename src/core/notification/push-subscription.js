import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount } from '#core/auth/user.js';
import { deleteByIds } from '#core/db/index.js';
import { createQuery } from '#core/db/query.js';
import { retryOnce, withTransaction } from '#core/db/transaction.js';
import { findUniqueViolation } from '#core/error/classify.js';
import { AppError } from '#core/error/index.js';
import { NOTIFICATION_PROVIDERS } from '#core/notification/providers/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { TABLE } from '#enums/table.js';
import { UNIQUE_INDEX } from '#enums/unique-index.js';
import { sha256, timingSafeEqual } from '#utils/hash.js';
import { assertUuid, uuidv7 } from '#utils/id.js';
import {
  isArray,
  isNonEmptyString,
  isPositiveInteger,
  isString,
} from '#utils/type.js';
import { isWebPushAuth, isWebPushKey } from '#utils/web-push.js';

// The length of push_subscriptions.token: no provider documents the longest token it gives.
export const PUSH_TOKEN_MAX_LENGTH = 4096;

const PROVIDER_IDS = Object.freeze(Object.values(NOTIFICATION_PROVIDERS)
  .filter((provider) => provider.channel === NOTIFICATION_CHANNEL.PUSH)
  .map((provider) => provider.id));
const SHA256_HEX_REGEXP = /^[0-9a-f]{64}$/;

// By the clock of the database, as every statement on sessions judges a session.
const LIVE_SQL = `
  SELECT ps.id, ps.provider, ps.token, ps.token_hash, ps.p256dh, ps.auth, ps.vapid_key_hash
  FROM push_subscriptions ps
  JOIN sessions s ON s.id = ps.session_id
  WHERE ps.user_id = :userId AND ps.provider IN (:providerIds) AND s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP(3)
  ORDER BY ps.created_at, ps.id
`;

const HOLDER_SQL = 'SELECT id, auth FROM push_subscriptions WHERE token_hash = :tokenHash AND session_id <> :sessionId FOR UPDATE';
const LEAVE_SQL = 'DELETE FROM push_subscriptions FORCE INDEX (PRIMARY) WHERE id = :id';
const OWN_SQL = 'SELECT id FROM push_subscriptions WHERE session_id = :sessionId AND user_id = :userId FOR UPDATE';
const UPDATE_SQL = `
  UPDATE push_subscriptions FORCE INDEX (PRIMARY)
  SET provider = :provider, token = :token, token_hash = :tokenHash, p256dh = :p256dh, auth = :auth, vapid_key_hash = :vapidKeyHash
  WHERE id = :id
`;
const INSERT_SQL = `
  INSERT INTO push_subscriptions (id, user_id, session_id, provider, token, token_hash, p256dh, auth, vapid_key_hash)
  VALUES (:id, :userId, :sessionId, :provider, :token, :tokenHash, :p256dh, :auth, :vapidKeyHash)
`;

// The token in the condition keeps a device that has registered again since the send read it.
const FORGOTTEN_SQL = 'DELETE FROM push_subscriptions FORCE INDEX (PRIMARY) WHERE id = :id AND token_hash = :tokenHash';

const SESSION_DEVICE_SQL = 'DELETE FROM push_subscriptions WHERE session_id = :sessionId AND user_id = :userId';

// A plain read: a session that has ended never lives again, and a row never moves to another session.
const ENDED_SQL = `
  SELECT ps.id
  FROM push_subscriptions ps
  JOIN sessions s ON s.id = ps.session_id
  WHERE s.revoked_at IS NOT NULL OR s.expires_at <= CURRENT_TIMESTAMP(3)
  ORDER BY ps.id
  LIMIT :limit
`;

const RACE_MESSAGE = 'A push subscription is saved again: another registration has written the same token first';

function run(sql, binding) {
  return createQuery(sql, binding).execute();
}

function isRaceOfDevices(error) {
  return findUniqueViolation(error)?.constraint === UNIQUE_INDEX.PUSH_SUBSCRIPTIONS_TOKEN_HASH;
}

export async function findLivePushSubscriptions(userId, providerIds) {
  const signature = 'findLivePushSubscriptions(userId, providerIds)';

  assertUuid(userId, signature, 'a user');

  if (!isArray(providerIds) || !providerIds.every((id) => isNonEmptyString(id))) {
    throw new TypeError(`${signature} requires the list of the ids of the push providers that are on`);
  }

  if (!providerIds.length) {
    return [];
  }

  return (await run(LIVE_SQL, { userId, providerIds })).fetchAll();
}

// A token reaches one device: registered under another session, the device has left it. The endpoint of Web Push is no
// secret, so its subscription moves only for whoever holds the auth secret it was made with.
async function leaveOtherSession({ tokenHash, sessionId, keys }) {
  const holder = (await run(HOLDER_SQL, { tokenHash, sessionId })).fetch();

  if (holder === null) {
    return false;
  }

  if (holder.auth !== null && !timingSafeEqual(holder.auth, keys?.auth)) {
    throw new AppError(ERROR_CODE.CONTACT_TAKEN);
  }

  await run(LEAVE_SQL, { id: holder.id });

  return true;
}

async function writeSubscription({
  userId,
  sessionId,
  provider,
  token,
  keys,
  vapidKeyHash,
}) {
  const tokenHash = sha256(token);
  const fields = {
    provider,
    token,
    tokenHash,
    p256dh: keys?.p256dh ?? null,
    auth: keys?.auth ?? null,
    vapidKeyHash,
  };

  await lockAccount(userId);
  await leaveOtherSession({ tokenHash, sessionId, keys });

  const own = (await run(OWN_SQL, { sessionId, userId })).fetch();

  if (own !== null) {
    await run(UPDATE_SQL, { id: own.id, ...fields });

    return own.id;
  }

  const id = uuidv7();

  await run(INSERT_SQL, {
    id,
    userId,
    sessionId,
    ...fields,
  });

  return id;
}

// Web Push encrypts a push to the keys of its subscription and signs it with the key of the app it was made for: FCM
// keeps both itself.
function hasKeysOfProvider(provider, { keys, vapidKeyHash }) {
  if (provider !== NOTIFICATION_PROVIDER.WEBPUSH) {
    return keys === null && vapidKeyHash === null;
  }

  return isWebPushKey(keys?.p256dh) && isWebPushAuth(keys?.auth) && isString(vapidKeyHash) && SHA256_HEX_REGEXP.test(vapidKeyHash);
}

// The user first, as every flow of a session locks it: one who is blocked gets 403. Of two registrations of one token
// under two sessions, the one that comes second fails on its hash and runs once more, as if it came after the other.
export async function savePushSubscription({
  userId,
  sessionId,
  provider,
  token,
  keys = null,
  vapidKeyHash = null,
} = {}) {
  const signature = 'savePushSubscription({ userId, sessionId, provider, token, keys, vapidKeyHash })';

  assertUuid(userId, signature, 'a user');
  assertUuid(sessionId, signature, 'a session');

  if (!PROVIDER_IDS.includes(provider) || !isNonEmptyString(token) || token.length > PUSH_TOKEN_MAX_LENGTH) {
    throw new TypeError(`${signature} requires a provider of the push channel and the token the device got from it, up to ${PUSH_TOKEN_MAX_LENGTH} characters`);
  }

  if (!hasKeysOfProvider(provider, { keys, vapidKeyHash })) {
    throw new TypeError(`${signature} requires for Web Push the keys of the subscription, p256dh and auth in base64url, and the hash of the key of the app it was made for, SHA-256 in lower-case hex; for another provider neither`);
  }

  return retryOnce(() => withTransaction(() => writeSubscription({
    userId,
    sessionId,
    provider,
    token,
    keys,
    vapidKeyHash,
  }), SESSION_TRANSACTION), { shouldRetry: isRaceOfDevices, message: RACE_MESSAGE });
}

export async function deletePushSubscription({ id, tokenHash } = {}) {
  const signature = 'deletePushSubscription({ id, tokenHash })';

  assertUuid(id, signature, 'a push subscription');

  if (!isString(tokenHash) || !SHA256_HEX_REGEXP.test(tokenHash)) {
    throw new TypeError(`${signature} requires the hash of the token as the send read it: SHA-256 in lower-case hex`);
  }

  return (await run(FORGOTTEN_SQL, { id, tokenHash })).affectedRows() > 0;
}

export async function deleteSessionPushSubscription({ userId, sessionId } = {}) {
  const signature = 'deleteSessionPushSubscription({ userId, sessionId })';

  assertUuid(userId, signature, 'a user');
  assertUuid(sessionId, signature, 'a session');

  return (await run(SESSION_DEVICE_SQL, { userId, sessionId })).affectedRows() > 0;
}

async function deleteEnded(limit) {
  const rows = (await run(ENDED_SQL, { limit })).fetchAll();

  return deleteByIds(TABLE.PUSH_SUBSCRIPTIONS, rows.map((row) => row.id));
}

// The devices of the sessions that have ended, revoked or expired: none of them gets a push any more. No age is kept: the
// token of a device is a capability of its session, gone with it.
export async function deleteEndedPushSubscriptions({ limit } = {}) {
  if (!isPositiveInteger(limit)) {
    throw new TypeError('deleteEndedPushSubscriptions({ limit }) requires limit to be a positive integer');
  }

  return withTransaction(() => deleteEnded(limit), SESSION_TRANSACTION);
}
