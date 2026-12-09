import { writeAudit } from '#core/audit/index.js';
import { ACCOUNT_CHANNELS, isListedEmailUnconfirmed } from '#core/auth/account.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { notify } from '#core/notification/index.js';
import {
  alertVerificationCap,
  confirmVerificationCode,
  readVerificationCode,
  sendVerificationCode,
} from '#core/verification/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { TABLE } from '#enums/table.js';
import { findUser, updateUserFields } from '#modules/users/users.repository.js';
import { nowUtc, toUtcIso } from '#utils/date.js';
import { assertUuid, isUuid } from '#utils/id.js';
import { normalizePhone } from '#utils/string.js';
import {
  isFunction,
  isNonEmptyObject,
  isNonEmptyString,
  isObject,
} from '#utils/type.js';
import { toIpAddress, toValidEmail } from '#utils/validate.js';

const PHONE_FIELD = 'phone';
const CALLING_CODE_OPERATOR = 'callingCode';

const REMOVED_PHONE_FIELDS = Object.freeze({ phone: null, phoneVerifiedAt: null });

const REMOVE_CONTACT_SIGNATURE = 'removeContactOf(user, { contactType, fields, isHeld, actorId, request })';

const ACCOUNT_CHANNELS_WITHOUT_EMAIL = Object.freeze(ACCOUNT_CHANNELS.filter((name) => name !== NOTIFICATION_CHANNEL.EMAIL));

function readEmail(email, signature) {
  const address = toValidEmail(email);

  if (address === null) {
    throw new TypeError(`${signature} requires an email`);
  }

  return address;
}

function isConfirmedEmail(user, email) {
  return user.email === email && user.emailVerifiedAt !== null && user.emailUndeliverableAt === null;
}

// A refusal by the daily cap of the contact type is told once the transaction it ended is over.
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
// already changes no row and keeps updated_at.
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
