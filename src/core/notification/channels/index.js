import { emailChannel } from '#core/notification/channels/email.js';
import { webChannel } from '#core/notification/channels/web.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { isString } from '#utils/type.js';

// A channel is { name, isImmediate, isEnabled(config), readRecipient(user, address) }, and one that is not immediate also
// { send(message, recipient), classify(error) }: a worker sends its rows. One with a contact, the key of notify({ to }) that
// names an address of its own, may go there; its markRefused({ userId, recipient }) and markDelivered({ userId, user,
// recipient }) keep the mark of a confirmed contact refused for good, and undeliverableType names the notice of the inbox
// a new mark writes. Another channel is one more record here.
export const NOTIFICATION_CHANNELS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: webChannel,
  [NOTIFICATION_CHANNEL.EMAIL]: emailChannel,
});

export function findNotificationChannel(name) {
  return isString(name) && Object.hasOwn(NOTIFICATION_CHANNELS, name)
    ? NOTIFICATION_CHANNELS[name]
    : null;
}

export function listEnabledChannels(config) {
  return Object.values(NOTIFICATION_CHANNELS)
    .filter((channel) => channel.isEnabled(config))
    .map((channel) => channel.name);
}

export function listSendingChannels(config) {
  return Object.values(NOTIFICATION_CHANNELS)
    .filter((channel) => !channel.isImmediate && channel.isEnabled(config))
    .map((channel) => channel.name);
}
