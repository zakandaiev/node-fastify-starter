import { toDate } from '#utils/date.js';
import { isUuid } from '#utils/id.js';
import { isNonEmptyString, isString } from '#utils/type.js';

export function assertPushSend(signature, tokenName, recipient, { notificationId, notificationType, expiresAt } = {}) {
  if (!isString(signature) || !isString(tokenName)) {
    throw new TypeError('assertPushSend(signature, tokenName, recipient, context) requires the signature of the caller and the name of the token of a subscription');
  }

  if (!isNonEmptyString(recipient?.token) || !isUuid(notificationId) || !isNonEmptyString(notificationType) || toDate(expiresAt) === null) {
    throw new TypeError(`${signature} requires a subscription with its ${tokenName}, the id and the type of the notification, and the end of the push`);
  }

  return true;
}
