import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';

// The row is the notification: it is written sent, and the inbox of its user reads it from there. Nothing sends it.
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
