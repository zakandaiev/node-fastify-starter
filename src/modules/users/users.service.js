import { writeAudit } from '#core/audit/index.js';
import { ACCOUNT_CHANNELS, isAdminCandidate, isListedEmailUnconfirmed } from '#core/auth/account.js';
import { revokeUserApiKeys } from '#core/auth/api-key.js';
import { enqueueGrantRevocations } from '#core/auth/revocation.js';
import { revokeAllSessions, SESSION_TRANSACTION } from '#core/auth/session.js';
import { assertOtherUser, lockAccount, lockActorAndUser } from '#core/auth/user.js';
import { assertActorHolds, readUserScopes } from '#core/authz/scope.js';
import { getContext } from '#core/context/index.js';
import { buildPatch } from '#core/db/patch.js';
import { afterCommit, isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { notify } from '#core/notification/index.js';
import { MUTED_FIELDS } from '#core/notification/recipient.js';
import { getStorage } from '#core/storage/index.js';
import { isStorageKey } from '#core/storage/key.js';
import { cancelUserTasks } from '#core/task/index.js';
import {
  alertVerificationCap,
  confirmVerificationCode,
  readVerificationCode,
  sendVerificationCode,
} from '#core/verification/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import { assertAdminGroupsKept } from '#modules/groups/groups.service.js';
import {
  AVATAR_KEY_FIELD,
  deleteUser,
  findUser,
  findUsers,
  readGroupIds,
  updateUserFields,
} from '#modules/users/users.repository.js';
import { mapSeries } from '#utils/async.js';
import { isTimeZone, nowUtc, toUtcIso } from '#utils/date.js';
import { assertUuid, isUuid } from '#utils/id.js';
import { diff, mapValues, pick } from '#utils/object.js';
import { isValidPersonName, normalizePersonName } from '#utils/person.js';
import { normalizePhone } from '#utils/string.js';
import {
  isBoolean,
  isFunction,
  isNonEmptyObject,
  isNonEmptyString,
  isObject,
  isString,
} from '#utils/type.js';
import { isEmail, toIpAddress, toValidEmail } from '#utils/validate.js';

const NAME_FIELDS = Object.freeze(['firstName', 'lastName']);

const PREFERENCE_FIELDS = Object.freeze(['locale', 'timezone']);

const AVATAR_FIELD = 'avatar';

const AVATAR_CHANGED_REASON = 'avatar-changed';

const PHONE_FIELD = 'phone';
const CALLING_CODE_OPERATOR = 'callingCode';

const REMOVED_PHONE_FIELDS = Object.freeze({ phone: null, phoneVerifiedAt: null });

const REMOVE_CONTACT_SIGNATURE = 'removeContactOf(user, { contactType, fields, isHeld, actorId, request })';

const PROFILE_FIELDS = Object.freeze([...NAME_FIELDS, ...PREFERENCE_FIELDS, ...MUTED_FIELDS, AVATAR_FIELD]);

// The status is no field of a change: a block ends the sessions, a write of the column would not.
const MANAGED_FIELDS = Object.freeze(['email', ...NAME_FIELDS]);

// A changed email changes its confirmation and its undeliverable mark too.
const CHANGED_FIELDS = Object.freeze([
  ...MANAGED_FIELDS,
  'emailVerifiedAt',
  'emailUndeliverableAt',
  ...PREFERENCE_FIELDS,
  ...MUTED_FIELDS,
  AVATAR_KEY_FIELD,
]);

const MANAGE_REQUIREMENT = Object.freeze([SCOPE.USERS_MANAGE]);

const ACCOUNT_CHANNELS_WITHOUT_EMAIL = Object.freeze(ACCOUNT_CHANNELS.filter((name) => name !== NOTIFICATION_CHANNEL.EMAIL));

const STATUS_ACTIONS = Object.freeze({
  [USER_STATUS.BLOCKED]: AUDIT_ACTION.USER_BLOCK,
  [USER_STATUS.ACTIVE]: AUDIT_ACTION.USER_UNBLOCK,
});

const LOCALES = Object.freeze(Object.values(LOCALE));

function isLocale(value) {
  return LOCALES.includes(value);
}

// The schema of a route checks the same: a caller outside a request is held to it too. A value is stored in the form
// it is searched and compared in, and one without a normalize as it came: the engine spells Europe/Kyiv as Europe/Kiev.
const FIELD_FORMS = Object.freeze({
  email: { isValid: isEmail, normalize: toValidEmail, expected: 'an email' },
  firstName: { isValid: isValidPersonName, normalize: normalizePersonName, expected: 'a name of a person' },
  lastName: { isValid: isValidPersonName, normalize: normalizePersonName, expected: 'a name of a person' },
  locale: { isValid: isLocale, expected: `one of ${LOCALES.join(', ')}` },
  timezone: { isValid: isTimeZone, expected: 'a time zone' },
});

function notFound() {
  return new AppError(ERROR_CODE.NOT_FOUND_ERROR);
}

// A switch is on or off: null, which clears a text field, would break its column.
function readFlag(field, value, signature) {
  if (!isBoolean(value)) {
    throw new TypeError(`${signature} requires ${field} to be a boolean`);
  }

  return value;
}

function normalizeField(field, value, signature) {
  if (MUTED_FIELDS.includes(field)) {
    return readFlag(field, value, signature);
  }

  if (value === null) {
    return null;
  }

  const form = FIELD_FORMS[field];

  if (!isString(value) || !form.isValid(value)) {
    throw new TypeError(`${signature} requires ${field} to be ${form.expected} or null`);
  }

  return isFunction(form.normalize)
    ? form.normalize(value)
    : value;
}

function normalizePatch(patch, signature) {
  return mapValues(patch, (value, field) => normalizeField(field, value, signature));
}

function readPatch(input, allowed, signature) {
  return normalizePatch(buildPatch(input, { allowed }), signature);
}

// The input only removes the avatar: a key there would let a caller name a file of somebody else. A new avatar is the
// file the request has stored, which counts as a field of the change.
function withAvatar(input, avatar, signature) {
  if (!isObject(input)) {
    return input;
  }

  const removal = input[AVATAR_FIELD];

  if (removal !== undefined && removal !== null) {
    throw new TypeError(`${signature} requires avatar of the input to be null: a new avatar is a file of request.uploadedFiles`);
  }

  if (avatar === undefined) {
    return input;
  }

  if (!isStorageKey(avatar?.key) || removal !== undefined) {
    throw new TypeError(`${signature} requires avatar to be a stored file of request.uploadedFiles, and no avatar in the input beside it`);
  }

  return { ...input, [AVATAR_FIELD]: avatar.key };
}

function readProfilePatch(input, avatar, signature) {
  const { [AVATAR_FIELD]: avatarKey, ...fields } = buildPatch(withAvatar(input, avatar, signature), { allowed: PROFILE_FIELDS });
  const patch = normalizePatch(fields, signature);

  return avatarKey === undefined
    ? patch
    : { ...patch, [AVATAR_KEY_FIELD]: avatarKey };
}

// Once the row names it no more: a rollback keeps the row and the file as they were.
async function removeAvatarFile(avatarKey) {
  if (avatarKey === null) {
    return false;
  }

  return afterCommit(() => getStorage().delete(avatarKey));
}

// The manager who sets an address answers for it: a sign-in through a provider that confirms the same address signs
// into this user.
function applyPatch(user, patch) {
  const after = { ...user, ...patch };

  if (!Object.hasOwn(patch, 'email') || patch.email === user.email) {
    return after;
  }

  return {
    ...after,
    emailVerifiedAt: patch.email === null
      ? null
      : nowUtc(),
    emailUndeliverableAt: null,
  };
}

function readChangedFields(before, after) {
  return Object.keys(diff(pick(before, CHANGED_FIELDS), pick(after, CHANGED_FIELDS)));
}

// One's own account has the routes of /me: here a manager would change their own email, which /me does not, or their
// own status.
function assertManagedCall({ id, actorId }, signature) {
  assertUuid(id, signature, 'a user');
  assertUuid(actorId, signature, 'the actor');

  return assertOtherUser(actorId, id, signature);
}

async function readHeldScopes(user) {
  return (await isAdminCandidate(user))
    ? [SCOPE_ALL]
    : readUserScopes(user.id);
}

// Every scope the user holds, before the change and after it: otherwise managing users would switch full access on
// or off for others. A request by an API key holds no more than the codes of its key.
async function assertManagedBy(actor, users, request) {
  const scopes = await mapSeries(users, (user) => readHeldScopes(user));

  return assertActorHolds(actor, {
    requirement: MANAGE_REQUIREMENT,
    scopes: scopes.flat(),
    ceiling: request?.apiKey?.scopes ?? null,
  });
}

export function listUsers(payload) {
  return findUsers(payload);
}

export async function readUser(id) {
  assertUuid(id, 'readUser(id)', 'a user');

  const user = await findUser(id);

  if (user === null) {
    throw notFound();
  }

  return user;
}

async function changeUser(id, patch, { actorId, request }) {
  const { actor, user } = await lockActorAndUser({ actorId, userId: id });
  const after = applyPatch(user, patch);

  await assertManagedBy(actor, [user, after], request);

  const fields = readChangedFields(user, after);

  if (!fields.length) {
    return findUser(id);
  }

  const updated = await updateUserFields(id, pick(after, fields));

  // The names of the fields, not their values: the record outlives the user, and an email or a name is theirs.
  await writeAudit({
    action: AUDIT_ACTION.USER_UPDATE,
    entityType: TABLE.USERS,
    entityId: id,
    actorId,
    meta: { fields },
    request,
  });

  return updated;
}

export async function updateUser({
  id,
  input,
  actorId,
  request,
} = {}) {
  const signature = 'updateUser({ id, input, actorId, request })';

  assertManagedCall({ id, actorId }, signature);

  const patch = readPatch(input, MANAGED_FIELDS, signature);

  return withTransaction(() => changeUser(id, patch, { actorId, request }), SESSION_TRANSACTION);
}

async function changeStatus(user, status, { actorId, request }) {
  const changed = await updateUserFields(user.id, { status });

  await writeAudit({
    action: STATUS_ACTIONS[status],
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId,
    request,
  });

  return changed;
}

// The sessions end even when the status is blocked already: a session may have been made around a block written
// outside this API. They end first: their marks then come right after the commit, ahead of the bumps of the cache,
// which wait for its Redis. The API keys go with them: an unblock must not bring back a key made during the incident.
export async function blockUser({ id, actorId, request } = {}) {
  assertManagedCall({ id, actorId }, 'blockUser({ id, actorId, request })');

  return withTransaction(async () => {
    const { actor, user } = await lockActorAndUser({ actorId, userId: id });

    await assertAdminGroupsKept(user);
    await assertManagedBy(actor, [user], request);
    await revokeAllSessions(id);
    await revokeUserApiKeys(id, { actorId, request });

    return user.status === USER_STATUS.BLOCKED
      ? findUser(id)
      : changeStatus(user, USER_STATUS.BLOCKED, { actorId, request });
  }, SESSION_TRANSACTION);
}

export async function unblockUser({ id, actorId, request } = {}) {
  assertManagedCall({ id, actorId }, 'unblockUser({ id, actorId, request })');

  return withTransaction(async () => {
    const { actor, user } = await lockActorAndUser({ actorId, userId: id });

    await assertManagedBy(actor, [user], request);

    return user.status === USER_STATUS.ACTIVE
      ? findUser(id)
      : changeStatus(user, USER_STATUS.ACTIVE, { actorId, request });
  }, SESSION_TRANSACTION);
}

// The foreign keys erase the memberships without records of their own: the record of the deletion names the groups,
// as that of a deleted group names its members. The sessions are revoked before their rows go, so that every process
// is told, and so are the grants of the providers, whose identities go with the row.
async function removeLocked(user, { actorId, request }) {
  const groupIds = await readGroupIds(user.id);

  await revokeAllSessions(user.id);
  await enqueueGrantRevocations(user.id);
  await deleteUser(user.id);
  await writeAudit({
    action: AUDIT_ACTION.USER_DELETE,
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId,
    meta: { groupIds },
    request,
  });
  await removeAvatarFile(user.avatarKey);

  return true;
}

export async function removeUser({ id, actorId, request } = {}) {
  assertManagedCall({ id, actorId }, 'removeUser({ id, actorId, request })');

  return withTransaction(async () => {
    const { actor, user } = await lockActorAndUser({ actorId, userId: id });

    await assertAdminGroupsKept(user);
    await assertManagedBy(actor, [user], request);

    return removeLocked(user, { actorId, request });
  }, SESSION_TRANSACTION);
}

export async function readOwnProfile(userId) {
  assertUuid(userId, 'readOwnProfile(userId)', 'a user');

  const user = await findUser(userId);

  // A session outlives its user only between the check of the request and this read.
  if (user === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  return user;
}

// The key a new avatar replaces is read under the lock of the row: of two changes at once, the later one removes the file
// of the earlier, which a read before the lock would leave behind.
export async function updateOwnProfile({ userId, input, avatar } = {}) {
  const signature = 'updateOwnProfile({ userId, input, avatar })';

  assertUuid(userId, signature, 'a user');

  const patch = readProfilePatch(input, avatar, signature);

  return withTransaction(async () => {
    const user = await lockAccount(userId);
    const after = applyPatch(user, patch);
    const fields = readChangedFields(user, after);

    if (!fields.length) {
      return findUser(userId);
    }

    const updated = await updateUserFields(userId, pick(after, fields));

    // A copy of the picture of a provider still to come would put back an avatar the user has just removed.
    if (fields.includes(AVATAR_KEY_FIELD)) {
      await cancelUserTasks({ userId, type: TASK_TYPE.USER_PROVIDER_PICTURE, reason: AVATAR_CHANGED_REASON });
      await removeAvatarFile(user.avatarKey);
    }

    return updated;
  }, SESSION_TRANSACTION);
}

function readEmail(email, signature) {
  const address = toValidEmail(email);

  if (address === null) {
    throw new TypeError(`${signature} requires an email`);
  }

  return address;
}

// One's own address, confirmed and taking mail: a code would change nothing.
function isConfirmedEmail(user, email) {
  return user.email === email && user.emailVerifiedAt !== null && user.emailUndeliverableAt === null;
}

// Under the lock of the user, one's own working contact is no change; a refusal by the daily cap of the contact type is
// told once the transaction it ended is over.
async function issueCode({
  userId,
  contactType,
  address,
  isCurrent,
}) {
  try {
    return await withTransaction(async () => {
      const user = await lockAccount(userId);

      if (isCurrent(user, address)) {
        throw new AppError(ERROR_CODE.NO_CHANGES);
      }

      return sendVerificationCode({ userId, contactType, address });
    }, SESSION_TRANSACTION);
  } catch (error) {
    await alertVerificationCap(error);

    throw error;
  }
}

async function readContactCode(userId, contactType, signature) {
  assertUuid(userId, signature, 'a user');

  const state = await readVerificationCode({ userId, contactType });

  if (state === null) {
    throw new AppError(ERROR_CODE.CODE_EXPIRED);
  }

  return state;
}

// A request repeated after its answer was lost finds the code used: the contact it confirmed answers it as the first did.
async function confirmContact({
  userId,
  contactType,
  address,
  code,
  isCurrent,
  onConfirmed,
}) {
  try {
    return await confirmVerificationCode({
      userId,
      contactType,
      address,
      code,
      onConfirmed,
    });
  } catch (error) {
    if (error?.code !== ERROR_CODE.CODE_EXPIRED) {
      throw error;
    }

    const user = await findUser(userId);

    if (user === null || !isCurrent(user, address)) {
      throw error;
    }

    return user;
  }
}

// Whoever holds another account's address gets the code all the same: a refusal here would tell who has signed up, and
// the confirmation refuses the address anyway.
export async function sendEmailCode({ userId, email } = {}) {
  const signature = 'sendEmailCode({ userId, email })';

  assertUuid(userId, signature, 'a user');

  return issueCode({
    userId,
    contactType: CONTACT_TYPE.EMAIL,
    address: readEmail(email, signature),
    isCurrent: isConfirmedEmail,
  });
}

export function readEmailCode(userId) {
  return readContactCode(userId, CONTACT_TYPE.EMAIL, 'readEmailCode(userId)');
}

// The address the change leaves hears of it while it was confirmed and took mail: whoever lost the account learns of it
// there, as a confirmed email lets its holder sign in through a provider that confirms it.
function notifyEmailChanged(user, email, { request, now }) {
  const previous = user.emailVerifiedAt !== null && user.emailUndeliverableAt === null
    ? user.email
    : null;

  return notify({
    to: previous === null
      ? { userId: user.id }
      : { userId: user.id, email: previous },
    type: NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
    payload: { email, ip: toIpAddress(request?.ip), changedAt: toUtcIso(now) },
    channels: previous === null
      ? ACCOUNT_CHANNELS_WITHOUT_EMAIL
      : ACCOUNT_CHANNELS,
  });
}

// An address of the admin list stays off a row no provider identity of which confirms it, as a merge into such a row
// does. Another user's address breaks the unique index: the answer is a 422 on email, and the code stays live.
async function confirmEmailOf(user, email, { request }) {
  if (await isListedEmailUnconfirmed({ userId: user.id, email })) {
    throw new AppError(ERROR_CODE.CONTACT_TAKEN);
  }

  const now = nowUtc();
  const isChanged = user.email !== email;
  const updated = await updateUserFields(user.id, { email, emailVerifiedAt: now, emailUndeliverableAt: null });

  await writeAudit({
    action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId: user.id,
    meta: { contactType: CONTACT_TYPE.EMAIL, isChanged },
    request,
  });

  if (isChanged) {
    await notifyEmailChanged(user, email, { request, now });
  }

  return updated;
}

export async function confirmEmail({
  userId,
  email,
  code,
  request,
} = {}) {
  const signature = 'confirmEmail({ userId, email, code, request })';

  assertUuid(userId, signature, 'a user');

  const address = readEmail(email, signature);

  return confirmContact({
    userId,
    contactType: CONTACT_TYPE.EMAIL,
    address,
    code,
    isCurrent: isConfirmedEmail,
    onConfirmed: (user) => confirmEmailOf(user, address, { request }),
  });
}

function readPhone(phone, signature) {
  const number = normalizePhone(phone, { isInternational: true });

  if (number === null) {
    throw new TypeError(`${signature} requires a phone, an international number with its "+"`);
  }

  return number;
}

function isConfirmedPhone(user, phone) {
  return user.phone === phone && user.phoneVerifiedAt !== null;
}

// A number of a country config.notification.sms.callingCodes leaves out, or one no provider that is on reaches, could
// never be sent its code: refused before one is made, with the codes of the countries the app texts.
function assertTextablePhone(phone) {
  if (findNotificationChannel(NOTIFICATION_CHANNEL.SMS).isSendable(phone, getContext().config)) {
    return true;
  }

  throw new AppError(ERROR_CODE.VALIDATION_ERROR, {
    validation: [{
      column: PHONE_FIELD,
      columnValue: phone,
      operator: CALLING_CODE_OPERATOR,
      operatorValue: [...getContext().config.notification.sms.callingCodes],
    }],
  });
}

// Another account may hold the same number: a phone confirms nobody's identity, it is an address for the messages alone.
export async function sendPhoneCode({ userId, phone } = {}) {
  const signature = 'sendPhoneCode({ userId, phone })';

  assertUuid(userId, signature, 'a user');

  const number = readPhone(phone, signature);

  assertTextablePhone(number);

  return issueCode({
    userId,
    contactType: CONTACT_TYPE.PHONE,
    address: number,
    isCurrent: isConfirmedPhone,
  });
}

export function readPhoneCode(userId) {
  return readContactCode(userId, CONTACT_TYPE.PHONE, 'readPhoneCode(userId)');
}

async function confirmPhoneOf(user, phone, { request }) {
  const updated = await updateUserFields(user.id, { phone, phoneVerifiedAt: nowUtc() });

  await writeAudit({
    action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId: user.id,
    meta: { contactType: CONTACT_TYPE.PHONE, isChanged: user.phone !== phone },
    request,
  });

  return updated;
}

export async function confirmPhone({
  userId,
  phone,
  code,
  request,
} = {}) {
  const signature = 'confirmPhone({ userId, phone, code, request })';

  assertUuid(userId, signature, 'a user');

  const number = readPhone(phone, signature);

  return confirmContact({
    userId,
    contactType: CONTACT_TYPE.PHONE,
    address: number,
    code,
    isCurrent: isConfirmedPhone,
    onConfirmed: (user) => confirmPhoneOf(user, number, { request }),
  });
}

// The fields go whether or not the contact is held, such as a link of a chat not yet used: a write of what the row holds
// already changes no row and keeps updated_at. The caller holds the lock of the row.
export async function removeContactOf(user, {
  contactType,
  fields,
  isHeld,
  actorId,
  request,
} = {}) {
  if (!isObject(user) || !isUuid(user.id)) {
    throw new TypeError(`${REMOVE_CONTACT_SIGNATURE} requires the locked row of a user`);
  }

  if (!isNonEmptyString(contactType) || !isNonEmptyObject(fields) || !isFunction(isHeld)) {
    throw new TypeError(`${REMOVE_CONTACT_SIGNATURE} requires the type of the contact, the fields that clear it and isHeld(user), whether the user holds it`);
  }

  if (!isInTransaction()) {
    throw new Error(`${REMOVE_CONTACT_SIGNATURE} runs inside withTransaction(), under the lock of the user`);
  }

  await updateUserFields(user.id, fields);

  if (!isHeld(user)) {
    return false;
  }

  await writeAudit({
    action: AUDIT_ACTION.USER_CONTACT_REMOVE,
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId,
    meta: { contactType },
    request,
  });

  return true;
}

// Whatever the state of the channel: a number stays removable once the app no longer texts.
export async function removePhone({ userId, request } = {}) {
  assertUuid(userId, 'removePhone({ userId, request })', 'a user');

  return withTransaction(async () => {
    const user = await lockAccount(userId);

    return removeContactOf(user, {
      contactType: CONTACT_TYPE.PHONE,
      fields: REMOVED_PHONE_FIELDS,
      isHeld: (held) => held.phone !== null,
      actorId: user.id,
      request,
    });
  }, SESSION_TRANSACTION);
}

export async function removeOwnAccount({ userId, request } = {}) {
  assertUuid(userId, 'removeOwnAccount({ userId, request })', 'a user');

  return withTransaction(async () => {
    const user = await lockAccount(userId);

    await assertAdminGroupsKept(user);

    return removeLocked(user, { actorId: userId, request });
  }, SESSION_TRANSACTION);
}
