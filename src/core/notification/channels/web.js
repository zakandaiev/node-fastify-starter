import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';

export const webChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.WEB,
  isImmediate: true,
  isEnabled() {
    return true;
  },
  readRecipient(user) {
    return user ?? null;
  },
});
