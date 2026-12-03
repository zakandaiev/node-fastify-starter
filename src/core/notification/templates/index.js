import userApiKeyCreated from '#core/notification/templates/user-api-key-created.js';
import userEmailChanged from '#core/notification/templates/user-email-changed.js';
import userEmailUndeliverable from '#core/notification/templates/user-email-undeliverable.js';
import userIdentityLinked from '#core/notification/templates/user-identity-linked.js';
import userTelegramLinked from '#core/notification/templates/user-telegram-linked.js';
import userTelegramUndeliverable from '#core/notification/templates/user-telegram-undeliverable.js';
import userTelegramUnlinked from '#core/notification/templates/user-telegram-unlinked.js';
import userVerifyEmail from '#core/notification/templates/user-verify-email.js';
import userVerifyPhone from '#core/notification/templates/user-verify-phone.js';
import userWelcome from '#core/notification/templates/user-welcome.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { isString } from '#utils/type.js';

// A type without the function of a channel never takes that channel, and one that gives null for a payload cancels its
// row; isAddressable lets notify() send it to an address of its own, and isMutable lets a user silence it on a channel.
// Another type is one more record here.
export const NOTIFICATION_TEMPLATES = Object.freeze({
  [NOTIFICATION_TYPE.USER_WELCOME]: userWelcome,
  [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: userIdentityLinked,
  [NOTIFICATION_TYPE.USER_VERIFY_EMAIL]: userVerifyEmail,
  [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: userEmailChanged,
  [NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE]: userEmailUndeliverable,
  [NOTIFICATION_TYPE.USER_VERIFY_PHONE]: userVerifyPhone,
  [NOTIFICATION_TYPE.USER_TELEGRAM_LINKED]: userTelegramLinked,
  [NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED]: userTelegramUnlinked,
  [NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE]: userTelegramUndeliverable,
  [NOTIFICATION_TYPE.USER_API_KEY_CREATED]: userApiKeyCreated,
});

export function findNotificationTemplate(type) {
  return isString(type) && Object.hasOwn(NOTIFICATION_TEMPLATES, type)
    ? NOTIFICATION_TEMPLATES[type]
    : null;
}
