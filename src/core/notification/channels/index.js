import { emailChannel } from '#core/notification/channels/email.js';
import { pushChannel } from '#core/notification/channels/push.js';
import { smsChannel } from '#core/notification/channels/sms.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { webChannel } from '#core/notification/channels/web.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { isFunction, isString } from '#utils/type.js';

// A channel without isSendable() sends to every address it reads; one without markRefused() keeps no undeliverable mark
// of its contact, and one without markDelivered() clears none by a delivery; isAddressNamed lets the notice of a mark name
// the refused address. Another channel is one more record here.
export const NOTIFICATION_CHANNELS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: webChannel,
  [NOTIFICATION_CHANNEL.EMAIL]: emailChannel,
  [NOTIFICATION_CHANNEL.SMS]: smsChannel,
  [NOTIFICATION_CHANNEL.TELEGRAM]: telegramChannel,
  [NOTIFICATION_CHANNEL.PUSH]: pushChannel,
});

export function findNotificationChannel(name) {
  return isString(name) && Object.hasOwn(NOTIFICATION_CHANNELS, name)
    ? NOTIFICATION_CHANNELS[name]
    : null;
}

export function isSendableRecipient(channel, recipient, config) {
  return !isFunction(channel.isSendable) || channel.isSendable(recipient, config);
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
