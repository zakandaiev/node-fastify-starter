import { classifyFanOutError, sendToSubscriptions } from '#core/notification/channels/fan-out.js';
import { listChannelProviders } from '#core/notification/providers/index.js';
import { deletePushSubscription, findLivePushSubscriptions } from '#core/notification/push-subscription.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { addToDate } from '#utils/date.js';
import { isUuid } from '#utils/id.js';

const MUTED_FIELD = 'isPushMuted';

function deleteSubscription(subscription) {
  return deletePushSubscription({ id: subscription.id, tokenHash: subscription.tokenHash });
}

function listProviderIds(config) {
  return listChannelProviders(config, NOTIFICATION_CHANNEL.PUSH).map((provider) => provider.id);
}

// No contact and no readRecipient(): a device is no address of the user but a subscription of a session, which
// findRecipient() finds at each send. No mark either: a subscription its provider refused for good is deleted.
export const pushChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.PUSH,
  isImmediate: false,
  mutedField: MUTED_FIELD,
  isEnabled(config) {
    return listProviderIds(config).length > 0;
  },
  async findRecipient(user, { config }) {
    if (!isUuid(user?.id)) {
      return null;
    }

    const subscriptions = await findLivePushSubscriptions(user.id, listProviderIds(config));

    return subscriptions.length
      ? subscriptions
      : null;
  },
  send(message, recipient, { row, expiresAt }) {
    return sendToSubscriptions(NOTIFICATION_CHANNEL.PUSH, message, recipient, { row, expiresAt, deleteSubscription });
  },
  classify: classifyFanOutError,
  readEndsAt(row, config) {
    return addToDate(row.createdAt, config.notification.push.ttl);
  },
});
