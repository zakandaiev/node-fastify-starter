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

// The key of notify({ to }) that names an address of its own.
const CONTACT_FIELD = 'phone';

const MUTED_FIELD = 'isSmsMuted';

function toPhone(value) {
  return normalizePhone(value, { isInternational: true });
}

// No undeliverable mark: no template of the core texts the stored number, a code goes to the number it confirms. A type
// that does adds markRefused and undeliverableType, as the email channel has them.
export const smsChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.SMS,
  isImmediate: false,
  contact: CONTACT_FIELD,
  mutedField: MUTED_FIELD,
  isEnabled(config) {
    return listChannelProviders(config, NOTIFICATION_CHANNEL.SMS).length > 0;
  },
  // An address of the row's own, such as one a code confirms; otherwise the number the user has confirmed.
  readRecipient(user, address = null) {
    if (address !== null) {
      return toPhone(address);
    }

    return user?.phoneVerifiedAt
      ? toPhone(user.phone)
      : null;
  },
  // A number the app may pay to text: of a country config.notification.sms.callingCodes names, and one a provider that is
  // on reaches. Asked at each send too: a list changed since the number was confirmed holds for it as well.
  isSendable(recipient, config = getContext().config) {
    return hasCallingCode(config.notification.sms.callingCodes, recipient)
      && listCandidates(config, NOTIFICATION_CHANNEL.SMS, recipient).length > 0;
  },
  send(message, recipient, { row }) {
    return sendThroughProviders(NOTIFICATION_CHANNEL.SMS, message, recipient, { row });
  },
  classify: classifyChainError,
});
