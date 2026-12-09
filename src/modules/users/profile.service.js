import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount } from '#core/auth/user.js';
import { buildPatch } from '#core/db/patch.js';
import { withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { MUTED_FIELDS } from '#core/notification/recipient.js';
import { isStorageKey } from '#core/storage/key.js';
import { cancelUserTasks } from '#core/task/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { assertAdminGroupsKept } from '#modules/groups/groups.service.js';
import { AVATAR_KEY_FIELD, findUser, updateUserFields } from '#modules/users/users.repository.js';
import {
  applyPatch,
  NAME_FIELDS,
  normalizePatch,
  PREFERENCE_FIELDS,
  readChangedFields,
  removeAvatarFile,
  removeLockedUser,
} from '#modules/users/users.service.js';
import { assertUuid } from '#utils/id.js';
import { pick } from '#utils/object.js';
import { isObject } from '#utils/type.js';

const AVATAR_FIELD = 'avatar';

const AVATAR_CHANGED_REASON = 'avatar-changed';

const PROFILE_FIELDS = Object.freeze([...NAME_FIELDS, ...PREFERENCE_FIELDS, ...MUTED_FIELDS, AVATAR_FIELD]);

// The input only removes the avatar: a key there would let a caller name a file of somebody else.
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

export async function removeOwnAccount({ userId, request } = {}) {
  assertUuid(userId, 'removeOwnAccount({ userId, request })', 'a user');

  return withTransaction(async () => {
    const user = await lockAccount(userId);

    await assertAdminGroupsKept(user);

    return removeLockedUser(user, { actorId: userId, request });
  }, SESSION_TRANSACTION);
}
