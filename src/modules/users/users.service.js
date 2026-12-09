import { writeAudit } from '#core/audit/index.js';
import { isAdminCandidate } from '#core/auth/account.js';
import { revokeUserApiKeys } from '#core/auth/api-key.js';
import { enqueueGrantRevocations } from '#core/auth/revocation.js';
import { revokeAllSessions, SESSION_TRANSACTION } from '#core/auth/session.js';
import { assertOtherUser, lockActorAndUser } from '#core/auth/user.js';
import { assertActorHolds, readUserScopes } from '#core/authz/scope.js';
import { buildPatch } from '#core/db/patch.js';
import { afterCommit, isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { MUTED_FIELDS } from '#core/notification/recipient.js';
import { getStorage } from '#core/storage/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { LOCALE } from '#enums/locale.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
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
import { isTimeZone, nowUtc } from '#utils/date.js';
import { assertUuid } from '#utils/id.js';
import { diff, mapValues, pick } from '#utils/object.js';
import { isValidPersonName, normalizePersonName } from '#utils/person.js';
import { isBoolean, isFunction, isString } from '#utils/type.js';
import { isEmail, toValidEmail } from '#utils/validate.js';

export const NAME_FIELDS = Object.freeze(['firstName', 'lastName']);

export const PREFERENCE_FIELDS = Object.freeze(['locale', 'timezone']);

// The status is no field of a change: a block ends the sessions, a write of the column would not.
const MANAGED_FIELDS = Object.freeze(['email', ...NAME_FIELDS]);

const CHANGED_FIELDS = Object.freeze([
  ...MANAGED_FIELDS,
  'emailVerifiedAt',
  'emailUndeliverableAt',
  ...PREFERENCE_FIELDS,
  ...MUTED_FIELDS,
  AVATAR_KEY_FIELD,
]);

const MANAGE_REQUIREMENT = Object.freeze([SCOPE.USERS_MANAGE]);

const STATUS_ACTIONS = Object.freeze({
  [USER_STATUS.BLOCKED]: AUDIT_ACTION.USER_BLOCK,
  [USER_STATUS.ACTIVE]: AUDIT_ACTION.USER_UNBLOCK,
});

const LOCALES = Object.freeze(Object.values(LOCALE));

function isLocale(value) {
  return LOCALES.includes(value);
}

// A field without a normalize is stored as it came: the engine spells Europe/Kyiv as Europe/Kiev.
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

export function normalizePatch(patch, signature) {
  return mapValues(patch, (value, field) => normalizeField(field, value, signature));
}

function readPatch(input, allowed, signature) {
  return normalizePatch(buildPatch(input, { allowed }), signature);
}

// Once the row names it no more: a rollback keeps the row and the file as they were.
export async function removeAvatarFile(avatarKey) {
  if (avatarKey === null) {
    return false;
  }

  return afterCommit(() => getStorage().delete(avatarKey));
}

export function applyPatch(user, patch) {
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

export function readChangedFields(before, after) {
  return Object.keys(diff(pick(before, CHANGED_FIELDS), pick(after, CHANGED_FIELDS)));
}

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
// which wait for its Redis.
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
export async function removeLockedUser(user, { actorId, request } = {}) {
  const signature = 'removeLockedUser(user, { actorId, request })';

  assertUuid(user?.id, signature, 'the locked row of a user');

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(), under the lock of the user`);
  }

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

    return removeLockedUser(user, { actorId, request });
  }, SESSION_TRANSACTION);
}
