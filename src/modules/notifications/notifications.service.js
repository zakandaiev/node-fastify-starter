import { getContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { findNotificationChannel, listEnabledChannels } from '#core/notification/channels/index.js';
import { findNotificationProvider, readProviderSettings } from '#core/notification/providers/index.js';
import { deleteSessionPushSubscription, savePushSubscription } from '#core/notification/push-subscription.js';
import {
  findNotifiedUser,
  findSendableRecipient,
  isChannelMuted,
  isMutableChannel,
} from '#core/notification/recipient.js';
import { renderNotification } from '#core/notification/render.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import {
  findFeedAnchor,
  findNewestNotification,
  findNotifications,
  findNotificationsSince,
  findRecentNotificationIds,
  hasNotification,
  markAllRead,
  markRead,
} from '#modules/notifications/notifications.repository.js';
import { readOwnProfile } from '#modules/users/users.service.js';
import { mapSeries } from '#utils/async.js';
import { assertUuid } from '#utils/id.js';
import { isWebPushEndpoint, toVapidKeyHash } from '#utils/web-push.js';
import { inspect } from 'node:util';

const ENDPOINT_FIELD = 'endpoint';
const PUSH_SERVICE_OPERATOR = 'pushService';

// A web row is written only once its template has given a message for its payload: none at a read is a fault of the
// template, not a row to leave out.
function toNotification({ payload, readAt, ...row }, { locale, timezone }) {
  const message = renderNotification({
    type: row.type,
    channel: NOTIFICATION_CHANNEL.WEB,
    payload,
    locale,
    timeZone: timezone,
  });

  if (message === null) {
    throw new TypeError(`The web template of ${inspect(row.type)} gives no message for the row ${row.id}`);
  }

  return {
    ...row,
    title: message.title,
    body: message.body,
    url: message.url,
    isRead: readAt !== null,
    readAt,
  };
}

// The language and the time zone of the user are read once for the whole page, from their row: the token has neither.
export async function listNotifications(userId, payload) {
  assertUuid(userId, 'listNotifications(userId, payload)', 'a user');

  const user = await readOwnProfile(userId);
  const result = await findNotifications(userId, payload);

  return { ...result, data: result.data.map((row) => toNotification(row, user)) };
}

async function renderNotifications(userId, rows) {
  const user = await readOwnProfile(userId);

  return rows.map((row) => toNotification(row, user));
}

// The inbox as the feed of a stream: its rows by the moment they were made, each event a notification as the list gives it.
export const notificationFeed = Object.freeze({
  event: REALTIME_EVENT.NOTIFICATION,
  findAnchor({ userId, cursorId }) {
    return findFeedAnchor(userId, cursorId);
  },
  findNewest({ userId }) {
    return findNewestNotification(userId);
  },
  pull({ userId, since, limit }) {
    return findNotificationsSince(userId, { since, limit });
  },
  render({ userId, rows }) {
    return renderNotifications(userId, rows);
  },
  findRecent({ userIds, since, windowMs }) {
    return findRecentNotificationIds(userIds, { since, windowMs });
  },
});

export async function markNotificationRead({ userId, id } = {}) {
  const signature = 'markNotificationRead({ userId, id })';

  assertUuid(userId, signature, 'a user');
  assertUuid(id, signature, 'a notification');

  if (await markRead(userId, id)) {
    return true;
  }

  if (await hasNotification(userId, id)) {
    return false;
  }

  throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
}

export async function markAllNotificationsRead(userId) {
  assertUuid(userId, 'markAllNotificationsRead(userId)', 'a user');

  return markAllRead(userId);
}

async function toChannelSetting(channel, user, config) {
  const recipient = await findSendableRecipient(channel, user, { config });

  return {
    channel: channel.name,
    isMutable: isMutableChannel(channel),
    isMuted: isChannelMuted(channel, user),
    isReachable: recipient !== null,
  };
}

// The user as a send reads them: their contacts, their marks and their flags, with the chat of Telegram, which no read of
// the profile gives.
export async function listNotificationChannels(userId) {
  assertUuid(userId, 'listNotificationChannels(userId)', 'a user');

  const user = await findNotifiedUser(userId);

  if (user === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  const { config } = getContext();

  return mapSeries(listEnabledChannels(config), (name) => toChannelSetting(findNotificationChannel(name), user, config));
}

export function registerPushDevice({
  userId,
  sessionId,
  provider,
  token,
} = {}) {
  return savePushSubscription({
    userId,
    sessionId,
    provider,
    token,
  });
}

function requireWebPushSettings() {
  const settings = readProviderSettings(getContext().config, findNotificationProvider(NOTIFICATION_PROVIDER.WEBPUSH));

  if (settings === null) {
    throw new TypeError('Web Push is off: config.notification.push.providers.webpush has no settings, and its routes are not there');
  }

  return settings;
}

export function readWebPushKey() {
  return { publicKey: requireWebPushSettings().publicKey };
}

// Each send checks the rule again, but a device it refuses there is deleted without a word to the page.
function assertPushService(endpoint, settings) {
  if (isWebPushEndpoint(endpoint, settings.allowedHosts)) {
    return true;
  }

  throw new AppError(ERROR_CODE.VALIDATION_ERROR, {
    validation: [{
      column: ENDPOINT_FIELD,
      columnValue: endpoint,
      operator: PUSH_SERVICE_OPERATOR,
      operatorValue: [...settings.allowedHosts],
    }],
  });
}

// A push service refuses every push to a subscription made for another key than the one the app signs with.
function assertCurrentKey(applicationServerKey, settings) {
  if (applicationServerKey === settings.publicKey) {
    return true;
  }

  throw new AppError(ERROR_CODE.PUSH_KEY_MISMATCH);
}

export async function registerWebPushDevice({
  userId,
  sessionId,
  endpoint,
  keys,
  applicationServerKey,
} = {}) {
  const settings = requireWebPushSettings();

  assertPushService(endpoint, settings);
  assertCurrentKey(applicationServerKey, settings);

  return savePushSubscription({
    userId,
    sessionId,
    provider: NOTIFICATION_PROVIDER.WEBPUSH,
    token: endpoint,
    keys: { p256dh: keys?.p256dh, auth: keys?.auth },
    vapidKeyHash: toVapidKeyHash(settings.publicKey),
  });
}

export function removePushDevice({ userId, sessionId } = {}) {
  return deleteSessionPushSubscription({ userId, sessionId });
}
