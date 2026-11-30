import userEmailChanged from '#core/notification/templates/user-email-changed.js';
import userEmailUndeliverable from '#core/notification/templates/user-email-undeliverable.js';
import userIdentityLinked from '#core/notification/templates/user-identity-linked.js';
import userVerifyEmail from '#core/notification/templates/user-verify-email.js';
import userWelcome from '#core/notification/templates/user-welcome.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { isString } from '#utils/type.js';

// A template is { example, web, email }: a channel function gives the message of its channel from the payload, the
// locale and { timeZone }, or null when the payload is not for that channel; a type without a function never takes that
// channel. isAddressable lets notify() send it to an address of its own (to.email), not only to the confirmed contact.
// Another type is one more record here.
export const NOTIFICATION_TEMPLATES = Object.freeze({
  [NOTIFICATION_TYPE.USER_WELCOME]: userWelcome,
  [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: userIdentityLinked,
  [NOTIFICATION_TYPE.USER_VERIFY_EMAIL]: userVerifyEmail,
  [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: userEmailChanged,
  [NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE]: userEmailUndeliverable,
});

export function findNotificationTemplate(type) {
  return isString(type) && Object.hasOwn(NOTIFICATION_TEMPLATES, type)
    ? NOTIFICATION_TEMPLATES[type]
    : null;
}
