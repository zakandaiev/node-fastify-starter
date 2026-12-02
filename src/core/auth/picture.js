import { findSignInProvider } from '#core/auth/mini-app.js';
import { listPictureUrls, toValidPictureUrl } from '#core/auth/oauth/provider.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockUsers } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { isOutcomeUnknown } from '#core/db/error.js';
import { updateReturning } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { fetchExternal } from '#core/http/external.js';
import { findUpstreamError } from '#core/http/index.js';
import { isImageQueueIdle, processImage } from '#core/image/index.js';
import { IMAGE_INPUT_TYPES } from '#core/image/profile.js';
import { OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { getStorage } from '#core/storage/index.js';
import { toStorageKey } from '#core/storage/key.js';
import { isTaskClaimed } from '#core/task/index.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { TABLE } from '#enums/table.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { USER_STATUS } from '#enums/user-status.js';
import { convertMsToString, convertStringToMs } from '#utils/date.js';
import { assertUuid } from '#utils/id.js';
import { compact } from '#utils/object.js';
import { isNonEmptyArray, isNonEmptyString, isObject } from '#utils/type.js';

const SIGNATURE = 'copyProviderPicture({ userId, provider, pictureUrl, task })';
const SERVICE_PREFIX = 'picture-';
const AVATAR_FIELDS = Object.freeze(['avatarKey']);

const NOT_COPIED_MESSAGE = 'The picture of a provider is not copied to the avatar';
const REMOVE_FAILED_MESSAGE = 'Failed to remove a copy of the picture of a provider';
const BUSY_MESSAGE = 'The image queue has work: the picture of a provider is copied at a later attempt';

// Why a copy is cancelled: the task keeps it as its last error.
const REASON = Object.freeze({
  PROVIDER_OFF: 'provider-off',
  FETCH: 'fetch',
  IMAGE: 'image',
  TAKEN: 'taken',
});

// What may pass by a later attempt: the way there, the deadline, a failure of the upstream itself and the statuses that
// ask to come back later. A refusal of the picture, of its address, its type or its size stays as it is.
const TEMPORARY_FAILURES = Object.freeze([UPSTREAM_FAILURE.NETWORK, UPSTREAM_FAILURE.TIMEOUT]);
const TEMPORARY_STATUSES = Object.freeze([HTTP_STATUS.REQUEST_TIMEOUT, HTTP_STATUS.TOO_MANY_REQUESTS]);

function assertCopy({
  userId,
  provider,
  pictureUrl,
  task,
}) {
  assertUuid(userId, SIGNATURE, 'a user');

  if (!isObject(provider) || !isNonEmptyString(provider.id) || !isNonEmptyArray(provider.pictureHosts)) {
    throw new TypeError(`${SIGNATURE} requires the record of a provider of config.oauth that names its pictureHosts`);
  }

  if (toValidPictureUrl(pictureUrl) === null) {
    throw new TypeError(`${SIGNATURE} requires pictureUrl, the address of the picture a profile gives`);
  }

  assertUuid(task?.id, SIGNATURE, 'a task');
  assertUuid(task?.claimToken, SIGNATURE, 'the claim of a task');
}

function cancelCopy(copy, reason, details = {}) {
  getContext().log.warn(compact({
    ...details,
    userId: copy.userId,
    providerId: copy.providerId,
    reason,
  }), NOT_COPIED_MESSAGE);

  return { status: OUTBOX_OUTCOME.CANCELLED, reason };
}

async function removeCopy(key) {
  try {
    await getStorage().delete(key);
  } catch (error) {
    getContext().log.warn({ err: error }, REMOVE_FAILED_MESSAGE);

    return false;
  }

  return true;
}

// Written only while the avatar is empty and the task holds its claim: one the user has set while the picture came
// stays, a user blocked or deleted meanwhile gets none, and so does a user whose change of the avatar has cancelled the
// task, though they have removed it again since.
function takeCopy(copy, key) {
  return withTransaction(async () => {
    const [user = null] = await lockUsers([copy.userId]);

    if (user?.status !== USER_STATUS.ACTIVE || user.avatarKey !== null || !(await isTaskClaimed(copy.task))) {
      return false;
    }

    await updateReturning(TABLE.USERS, { avatarKey: key }, { where: { id: copy.userId }, returning: AVATAR_FIELDS });

    return true;
  }, SESSION_TRANSACTION);
}

// A write whose connection was lost may have committed: an orphan file is cheaper than a key that names a removed one.
async function landCopy(copy, key) {
  try {
    return await takeCopy(copy, key);
  } catch (error) {
    if (!isOutcomeUnknown(error)) {
      await removeCopy(key);
    }

    throw error;
  }
}

// A copy no row names is removed, whatever kept it off the row.
async function storeAvatar(copy, image) {
  const key = toStorageKey(image.extension);

  await getStorage().put(key, image.bytes);

  if (await landCopy(copy, key)) {
    return { status: OUTBOX_OUTCOME.SUCCESS };
  }

  await removeCopy(key);

  return cancelCopy(copy, REASON.TAKEN);
}

// pictureTimeout is the most a copy waits for its picture, whatever the addresses it tries: the next one gets what is
// left of it, and only after the upstream has failed the one before.
async function fetchFirst(copy, [url, ...rest], deadline) {
  try {
    return await fetchExternal(url, {
      service: `${SERVICE_PREFIX}${copy.providerId}`,
      allowedHosts: copy.provider.pictureHosts,
      allowedTypes: IMAGE_INPUT_TYPES,
      timeout: deadline.timeout,
    });
  } catch (error) {
    const msLeft = Math.floor(deadline.endsAt - performance.now());

    if (!rest.length || !findUpstreamError(error) || msLeft <= 0) {
      throw error;
    }

    return fetchFirst(copy, rest, { endsAt: deadline.endsAt, timeout: convertMsToString(msLeft) });
  }
}

function fetchPicture(copy) {
  const { config } = getContext();
  const { pictureTimeout } = config.oauth;
  const urls = listPictureUrls(copy.provider, {
    pictureUrl: copy.pictureUrl,
    size: config.upload.image.profiles[IMAGE_PROFILE.AVATAR].maxSize,
  });

  return fetchFirst(copy, urls, { timeout: pictureTimeout, endsAt: performance.now() + convertStringToMs(pictureTimeout) });
}

// An upload has someone waiting for it and the copy nobody: a queue that has work, before the fetch or once the picture
// has come, puts the copy off to a later attempt.
function assertQueueIdle() {
  if (!isImageQueueIdle()) {
    throw new Error(BUSY_MESSAGE);
  }

  return true;
}

async function copyPicture(copy) {
  assertQueueIdle();

  const { bytes } = await fetchPicture(copy);

  assertQueueIdle();

  const { image, refusal } = await processImage(bytes, IMAGE_PROFILE.AVATAR);

  return refusal
    ? cancelCopy(copy, REASON.IMAGE, { check: refusal.operator })
    : storeAvatar(copy, image);
}

function isTemporaryFailure({ reason, status }) {
  if (reason !== UPSTREAM_FAILURE.STATUS) {
    return TEMPORARY_FAILURES.includes(reason);
  }

  return status >= HTTP_STATUS.INTERNAL_SERVER_ERROR || TEMPORARY_STATUSES.includes(status);
}

// Resolves with the outcome of its task: copied, or cancelled with a warning that says why. A failure that may pass
// throws, and the task is tried again: the way there or the upstream itself, a busy image queue, the storage or the
// database. The failure of a fetch is the UpstreamError itself, which names what failed.
export async function copyProviderPicture({
  userId,
  provider,
  pictureUrl,
  task,
} = {}) {
  assertCopy({
    userId,
    provider,
    pictureUrl,
    task,
  });

  const copy = {
    userId,
    providerId: provider.id,
    provider,
    pictureUrl,
    task,
  };

  try {
    return await copyPicture(copy);
  } catch (error) {
    const upstreamError = findUpstreamError(error);

    if (upstreamError === null) {
      throw error;
    }

    if (isTemporaryFailure(upstreamError)) {
      throw upstreamError;
    }

    return cancelCopy(copy, REASON.FETCH, { err: error });
  }
}

// The task a new identity sets, payload { userId, providerId, pictureUrl }: by the time a worker takes it, the provider
// may be off, through OIDC and the Mini App alike, or name no hosts of pictures any more.
export async function runPictureTask(payload, row) {
  const provider = findSignInProvider(getContext().config, payload.providerId);

  if (provider === null || provider.pictureHosts === undefined) {
    return cancelCopy(payload, REASON.PROVIDER_OFF);
  }

  return copyProviderPicture({
    userId: payload.userId,
    provider,
    pictureUrl: payload.pictureUrl,
    task: row,
  });
}
