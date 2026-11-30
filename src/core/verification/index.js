import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { deleteByIds } from '#core/db/index.js';
import { createQuery } from '#core/db/query.js';
import { isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { notify, toChannelDedupKey } from '#core/notification/index.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import {
  convertMicrosecondsToMs,
  convertMsToWholeSeconds,
  convertStringToMicroseconds,
  convertStringToMinutes,
  convertStringToMs,
  isPositiveDuration,
  toUtcIso,
} from '#utils/date.js';
import { sha256, timingSafeEqual } from '#utils/hash.js';
import { assertUuid, uuidv7 } from '#utils/id.js';
import { ALPHABET, randomString } from '#utils/random.js';
import { toMailbox } from '#utils/string.js';
import {
  isFunction,
  isObject,
  isPositiveInteger,
  isString,
} from '#utils/type.js';
import { toValidEmail } from '#utils/validate.js';
import { inspect } from 'node:util';

// What each type of contact is checked, counted and sent by. Another type, such as a phone, is one more record here.
const CONTACT_TYPES = Object.freeze({
  [CONTACT_TYPE.EMAIL]: Object.freeze({
    normalize: toValidEmail,
    toMailbox,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    notificationType: NOTIFICATION_TYPE.USER_VERIFY_EMAIL,
  }),
});

const DURATION_KEYS = Object.freeze(['ttl', 'cooldown', 'dailyWindow']);
const COUNT_KEYS = Object.freeze(['maxAttempts', 'dailyLimit', 'addressDailyLimit']);

const HASH_SEPARATOR = ':';
const CODE_KEY_PREFIX = 'verification-code:';
const CODE_REGEXP = new RegExp(`^[0-9]{${VERIFICATION_CODE_LENGTH}}$`);

// A countdown that may be over: 0 seconds, where a Retry-After takes at least one.
const COUNTDOWN = Object.freeze({ min: 0 });

const OUTCOME = Object.freeze({
  CONFIRMED: 'confirmed',
  WRONG: 'wrong',
  EXPIRED: 'expired',
});

const DELIVERY_STATES = Object.freeze({
  [OUTBOX_STATUS.PENDING]: DELIVERY_STATE.PENDING,
  [OUTBOX_STATUS.PROCESSING]: DELIVERY_STATE.PENDING,
  [OUTBOX_STATUS.SENT]: DELIVERY_STATE.SENT,
  [OUTBOX_STATUS.FAILED]: DELIVERY_STATE.UNDELIVERABLE,
  [OUTBOX_STATUS.CANCELLED]: DELIVERY_STATE.UNDELIVERABLE,
});

// The flows lock the row of the user before they touch its codes, so a plain read sees what the last of them committed.
const LIVE_SQL = `
  SELECT id, code_hash, attempts,
    TIMESTAMPDIFF(MICROSECOND, created_at, CURRENT_TIMESTAMP(3)) AS age_microseconds,
    TIMESTAMPDIFF(MICROSECOND, CURRENT_TIMESTAMP(3), expires_at) AS left_microseconds
  FROM verification_codes
  WHERE user_id = :userId AND contact_type = :contactType AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
  ORDER BY created_at DESC, id DESC
`;

const USER_COUNT_SQL = `
  SELECT COUNT(*) AS count,
    TIMESTAMPDIFF(MICROSECOND, CURRENT_TIMESTAMP(3), MIN(created_at) + INTERVAL :windowMicroseconds MICROSECOND) AS wait_microseconds
  FROM verification_codes
  WHERE user_id = :userId AND created_at > CURRENT_TIMESTAMP(3) - INTERVAL :windowMicroseconds MICROSECOND
`;

// A code of a deleted user still counts: an account deleted and made again would start the count of the mailbox anew.
const ADDRESS_COUNT_SQL = `
  SELECT COUNT(*) AS count,
    TIMESTAMPDIFF(MICROSECOND, CURRENT_TIMESTAMP(3), MIN(created_at) + INTERVAL :windowMicroseconds MICROSECOND) AS wait_microseconds
  FROM verification_codes
  WHERE address_hash = :addressHash AND (user_id IS NULL OR user_id <> :userId)
    AND created_at > CURRENT_TIMESTAMP(3) - INTERVAL :windowMicroseconds MICROSECOND
`;

const INSERT_SQL = `
  INSERT INTO verification_codes (id, user_id, contact_type, address_hash, code_hash, expires_at)
  VALUES (:id, :userId, :contactType, :addressHash, :codeHash, CURRENT_TIMESTAMP(3) + INTERVAL :ttlMicroseconds MICROSECOND)
`;

const EXPIRES_SQL = 'SELECT expires_at FROM verification_codes WHERE id = :id';

// Every write goes by the primary key: the cleanup locks old rows through idx_verification_codes_created and their
// primary key, and a write that reached them through another index first would take the locks in the reverse order.
const RETIRE_SQL = 'UPDATE verification_codes FORCE INDEX (PRIMARY) SET used_at = CURRENT_TIMESTAMP(3) WHERE id IN (:ids) AND used_at IS NULL';
const CONSUME_SQL = 'UPDATE verification_codes FORCE INDEX (PRIMARY) SET used_at = CURRENT_TIMESTAMP(3) WHERE id = :id AND used_at IS NULL';
const WRONG_SQL = 'UPDATE verification_codes FORCE INDEX (PRIMARY) SET attempts = attempts + 1 WHERE id = :id AND used_at IS NULL';
const USED_UP_SQL = `
  UPDATE verification_codes FORCE INDEX (PRIMARY)
  SET attempts = attempts + 1, used_at = CURRENT_TIMESTAMP(3)
  WHERE id = :id AND used_at IS NULL
`;

const TAKE_OLD_SQL = `
  SELECT id
  FROM verification_codes FORCE INDEX (idx_verification_codes_created)
  WHERE created_at < CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND
  ORDER BY created_at, id
  LIMIT :limit
  FOR UPDATE SKIP LOCKED
`;

const DELIVERY_SQL = 'SELECT status FROM notifications WHERE dedup_key = :dedupKey AND user_id = :userId';

// At the start: a setting nobody can read would only show itself on the first code.
export function assertVerificationConfig(config) {
  const { verification } = config ?? {};

  if (!isObject(verification) || !isObject(config.rateLimit?.routes?.contactCheck) || !isPositiveDuration(config.worker?.clockSkew)) {
    throw new TypeError('assertVerificationConfig(config) requires the result of createConfig()');
  }

  const isValid = DURATION_KEYS.every((key) => isPositiveDuration(verification[key]))
    && COUNT_KEYS.every((key) => isPositiveInteger(verification[key]));

  if (!isValid) {
    throw new TypeError(`config.verification requires ${DURATION_KEYS.join(', ')} to be durations above zero and ${COUNT_KEYS.join(', ')} positive integers`);
  }

  if (convertStringToMs(verification.ttl) > convertStringToMs(verification.dailyWindow)) {
    throw new TypeError('config.verification requires ttl not to be longer than dailyWindow: the rows the caps count must hold the live code');
  }

  if (convertStringToMs(verification.cooldown) <= convertStringToMs(config.worker.clockSkew)) {
    throw new TypeError('config.verification requires cooldown to be longer than config.worker.clockSkew: the check takes the skew off the cooldown, which would then hold nothing');
  }

  const { max } = config.rateLimit.routes.contactCheck;

  if (!isPositiveInteger(max) || max < verification.maxAttempts) {
    throw new TypeError('config.rateLimit.routes.contactCheck requires max to be a whole number not below config.verification.maxAttempts: the limiter would refuse a code the database still takes');
  }

  return true;
}

function readContactType(contactType, signature) {
  if (!Object.hasOwn(CONTACT_TYPES, contactType)) {
    throw new TypeError(`${signature} requires contactType to be a value of CONTACT_TYPE: received ${inspect(contactType)}`);
  }

  return CONTACT_TYPES[contactType];
}

function readAddress(kind, address, signature) {
  const normalized = kind.normalize(address);

  if (normalized === null) {
    throw new TypeError(`${signature} requires address to be an address of its contact type`);
  }

  return normalized;
}

function hashCode(userId, address, code) {
  return sha256([userId, address, code].join(HASH_SEPARATOR));
}

function toCountdown(microseconds) {
  return convertMsToWholeSeconds(convertMicrosecondsToMs(microseconds), COUNTDOWN);
}

function refuse(waitMicroseconds) {
  return new AppError(ERROR_CODE.RATE_LIMIT_ERROR, {
    headers: { [HEADER.RETRY_AFTER]: String(convertMsToWholeSeconds(convertMicrosecondsToMs(waitMicroseconds))) },
  });
}

async function readRows(sql, binding) {
  const query = await createQuery(sql, binding).execute();

  return query.fetchAll();
}

async function writeRows(sql, binding) {
  const query = await createQuery(sql, binding).execute();

  return query.affectedRows();
}

function readLiveCodes(userId, contactType) {
  return readRows(LIVE_SQL, { userId, contactType });
}

async function readUserCount(userId, settings) {
  const [counted] = await readRows(USER_COUNT_SQL, { userId, windowMicroseconds: convertStringToMicroseconds(settings.dailyWindow) });

  return counted;
}

// A client that waited as long as resendIn said is never refused: the clock of the database steps back by up to
// config.worker.clockSkew, and the check takes that off the cooldown.
function readCooldownWait(live, { verification, worker }) {
  if (!live) {
    return 0;
  }

  const allowed = convertStringToMicroseconds(verification.cooldown) - convertStringToMicroseconds(worker.clockSkew);

  return Math.max(0, allowed - live.ageMicroseconds);
}

function readCapWait({ count, waitMicroseconds }, limit) {
  return count >= limit
    ? Math.max(0, waitMicroseconds)
    : 0;
}

// One refusal with the longest of the waits that apply: a client that waited out a shorter one would be refused again.
async function assertMayIssue({ userId, live, addressHash }, config) {
  const { verification } = config;
  const userCount = await readUserCount(userId, verification);
  const [addressCount] = await readRows(ADDRESS_COUNT_SQL, {
    userId,
    addressHash,
    windowMicroseconds: convertStringToMicroseconds(verification.dailyWindow),
  });
  const wait = Math.max(
    readCooldownWait(live, config),
    readCapWait(userCount, verification.dailyLimit),
    readCapWait(addressCount, verification.addressDailyLimit),
  );

  if (wait > 0) {
    throw refuse(wait);
  }

  return true;
}

// The soonest moment a next code may go: the cooldown of the live one, as the answers count it, and the daily cap.
async function readResendIn(userId, live, { verification }) {
  const cooldown = live
    ? Math.max(0, convertStringToMicroseconds(verification.cooldown) - live.ageMicroseconds)
    : 0;
  const userCount = await readUserCount(userId, verification);

  return toCountdown(Math.max(cooldown, readCapWait(userCount, verification.dailyLimit)));
}

async function readDelivery(userId, live, kind) {
  const dedupKey = toChannelDedupKey(`${CODE_KEY_PREFIX}${live.id}`, kind.channel);
  const [row = null] = await readRows(DELIVERY_SQL, { dedupKey, userId });

  return row === null
    ? DELIVERY_STATE.UNDELIVERABLE
    : DELIVERY_STATES[row.status];
}

async function readState(userId, contactType, kind) {
  const [live = null] = await readLiveCodes(userId, contactType);

  if (live === null) {
    return null;
  }

  const { config } = getContext();

  return {
    expiresIn: toCountdown(live.leftMicroseconds),
    resendIn: await readResendIn(userId, live, config),
    attemptsLeft: Math.max(0, config.verification.maxAttempts - live.attempts),
    delivery: await readDelivery(userId, live, kind),
  };
}

async function insertCode({
  userId,
  contactType,
  addressHash,
  codeHash,
}, verification) {
  const id = uuidv7();

  await writeRows(INSERT_SQL, {
    id,
    userId,
    contactType,
    addressHash,
    codeHash,
    ttlMicroseconds: convertStringToMicroseconds(verification.ttl),
  });

  const [{ expiresAt }] = await readRows(EXPIRES_SQL, { id });

  return { id, expiresAt: toUtcIso(expiresAt) };
}

// The message commits with its code or neither does: a code nobody was sent would hold the cooldown.
async function sendCode(inserted, {
  userId,
  kind,
  address,
  code,
}, verification) {
  const written = await notify({
    to: { userId, [findNotificationChannel(kind.channel).contact]: address },
    type: kind.notificationType,
    payload: {
      secret: { code },
      ttlMinutes: convertStringToMinutes(verification.ttl),
      expiresAt: inserted.expiresAt,
    },
    channels: [kind.channel],
    dedupKey: `${CODE_KEY_PREFIX}${inserted.id}`,
  });

  if (!written.length) {
    throw new Error(`sendVerificationCode() wrote no message: the ${kind.channel} channel is off, and a code is sent only while it is on`);
  }

  return written;
}

// A new code of a contact type ends the one before it; the code itself never leaves this function but in its message.
export async function sendVerificationCode({ userId, contactType, address } = {}) {
  const signature = 'sendVerificationCode({ userId, contactType, address })';

  assertUuid(userId, signature, 'a user');

  const kind = readContactType(contactType, signature);
  const normalized = readAddress(kind, address, signature);

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(), as its message does`);
  }

  const { config } = getContext();
  const { verification } = config;

  await lockAccount(userId);

  const live = await readLiveCodes(userId, contactType);
  const addressHash = sha256(kind.toMailbox(normalized));

  await assertMayIssue({ userId, live: live[0], addressHash }, config);

  if (live.length) {
    await writeRows(RETIRE_SQL, { ids: live.map((row) => row.id) });
  }

  const code = randomString(VERIFICATION_CODE_LENGTH, ALPHABET.DIGITS);
  const inserted = await insertCode({
    userId,
    contactType,
    addressHash,
    codeHash: hashCode(userId, normalized, code),
  }, verification);

  await sendCode(inserted, {
    userId,
    kind,
    address: normalized,
    code,
  }, verification);

  const { expiresIn, resendIn } = await readState(userId, contactType, kind);

  return { expiresIn, resendIn };
}

// The code that may be typed now, or null: no code, or it has expired, been used up or confirmed its address.
export async function readVerificationCode({ userId, contactType } = {}) {
  const signature = 'readVerificationCode({ userId, contactType })';

  assertUuid(userId, signature, 'a user');

  return readState(userId, contactType, readContactType(contactType, signature));
}

async function countWrongCode(live, { maxAttempts }) {
  const attempts = live.attempts + 1;
  const isUsedUp = attempts >= maxAttempts;

  await writeRows(isUsedUp ? USED_UP_SQL : WRONG_SQL, { id: live.id });

  return { status: OUTCOME.WRONG, attemptsLeft: Math.max(0, maxAttempts - attempts) };
}

async function checkCode({
  userId,
  contactType,
  address,
  code,
  onConfirmed,
}) {
  const user = await lockAccount(userId);
  const [live = null] = await readLiveCodes(userId, contactType);

  if (live === null) {
    return { status: OUTCOME.EXPIRED };
  }

  if (!timingSafeEqual(live.codeHash, hashCode(userId, address, code))) {
    return countWrongCode(live, getContext().config.verification);
  }

  if ((await writeRows(CONSUME_SQL, { id: live.id })) !== 1) {
    return { status: OUTCOME.EXPIRED };
  }

  return { status: OUTCOME.CONFIRMED, result: await onConfirmed(user) };
}

// A transaction of its own, never the caller's: a wrong code is counted by its commit, and a caller that threw inside its
// own transaction would roll the count back. onConfirmed(user) writes what the code confirms in the same transaction;
// a throw of it rolls the confirmation back too, and the code stays live.
export async function confirmVerificationCode({
  userId,
  contactType,
  address,
  code,
  onConfirmed,
} = {}) {
  const signature = 'confirmVerificationCode({ userId, contactType, address, code, onConfirmed })';

  assertUuid(userId, signature, 'a user');

  const kind = readContactType(contactType, signature);
  const normalized = readAddress(kind, address, signature);

  if (!isString(code) || !CODE_REGEXP.test(code) || !isFunction(onConfirmed)) {
    throw new TypeError(`${signature} requires code to be ${VERIFICATION_CODE_LENGTH} digits and onConfirmed a function`);
  }

  if (isInTransaction()) {
    throw new Error(`${signature} runs a transaction of its own: a wrong code is counted by its commit`);
  }

  const outcome = await withTransaction(() => checkCode({
    userId,
    contactType,
    address: normalized,
    code,
    onConfirmed,
  }), SESSION_TRANSACTION);

  if (outcome.status === OUTCOME.WRONG) {
    throw new AppError(ERROR_CODE.CODE_INVALID, { data: { attemptsLeft: outcome.attemptsLeft } });
  }

  if (outcome.status === OUTCOME.EXPIRED) {
    throw new AppError(ERROR_CODE.CODE_EXPIRED);
  }

  return outcome.result;
}

async function deleteOld(keepMicroseconds, limit) {
  const rows = await readRows(TAKE_OLD_SQL, { keepMicroseconds, limit });

  return deleteByIds(TABLE.VERIFICATION_CODES, rows.map((row) => row.id));
}

// By the moment a code was sent: the caps count codes of a day, whatever became of them.
export async function deleteOldVerificationCodes({ keepFor, limit } = {}) {
  if (!isPositiveDuration(keepFor) || !isPositiveInteger(limit)) {
    throw new TypeError('deleteOldVerificationCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer');
  }

  const keepMicroseconds = convertStringToMicroseconds(keepFor);

  return withTransaction(() => deleteOld(keepMicroseconds, limit), SESSION_TRANSACTION);
}
