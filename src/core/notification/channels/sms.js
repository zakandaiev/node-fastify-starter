import { getContext } from '#core/context/index.js';
import {
  classifyChainError,
  hasCallingCode,
  listCandidates,
  listChannelProviders,
  sendThroughProviders,
} from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { normalizePhone } from '#utils/string.js';

const CONTACT_FIELD = 'phone';

const MUTED_FIELD = 'isSmsMuted';

function toPhone(value) {
  return normalizePhone(value, { isInternational: true });
}

export const smsChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.SMS,
  isImmediate: false,
  contact: CONTACT_FIELD,
  mutedField: MUTED_FIELD,
  isEnabled(config) {
    return listChannelProviders(config, NOTIFICATION_CHANNEL.SMS).length > 0;
  },
  readRecipient(user, address = null) {
    if (address !== null) {
      return toPhone(address);
    }

    return user?.phoneVerifiedAt
      ? toPhone(user.phone)
      : null;
  },
  isSendable(recipient, config = getContext().config) {
    return hasCallingCode(config.notification.sms.callingCodes, recipient)
      && listCandidates(config, NOTIFICATION_CHANNEL.SMS, recipient).length > 0;
  },
  send(message, recipient, { row }) {
    return sendThroughProviders(NOTIFICATION_CHANNEL.SMS, message, recipient, { row });
  },
  classify: classifyChainError,
});
