import { createSchema } from '#core/schema/create-schema.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import {
  listNotificationChannels,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '#modules/notifications/notifications.service.js';
import { enumOf } from '#schemas/common/field.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { freezeDeep } from '#utils/object.js';

const TAGS = Object.freeze(['Notifications']);

const INBOX_RULE = 'The notifications of the web channel the user has: an email, a notification of another user and one of a type this version of the server has no template for are not among them';

const channelSetting = freezeDeep({
  properties: {
    channel: enumOf(Object.values(NOTIFICATION_CHANNEL), 'Channel'),
    isMutable: { type: 'boolean', description: 'The user may mute it by the flag of the profile named after it; the inbox has none' },
    isMuted: { type: 'boolean', description: 'Muted by the user: the notifications they may silence skip it; security notices and codes still go' },
    isReachable: { type: 'boolean', description: 'A notification reaches the user there now: the inbox always; another channel by a confirmed contact the app sends to, a linked chat of Telegram whose bot is not blocked among them' },
  },
  example: {
    channel: NOTIFICATION_CHANNEL.EMAIL,
    isMutable: true,
    isMuted: false,
    isReachable: true,
  },
});

const CHANNEL_SETTING_FIELDS = Object.freeze(Object.keys(channelSetting.properties));

export async function getNotifications(request, reply) {
  return reply.list(await listNotifications(request.user.id, request.query));
}

export const getNotificationsSchema = createSchema(notificationSchema, paginationSchema)
  .meta({
    tags: TAGS,
    summary: 'List the notifications of the user, the newest first',
    description: `${INBOX_RULE}. Each is written at the read in the language of the profile of the user, and names a moment in the time zone of the profile`,
  })
  .query(['isRead', 'sort', 'limit', 'offset'])
  .response(HTTP_STATUS.OK, { data: Object.keys(notificationSchema.properties), format: 'array' })
  .defaultResponses()
  .build();

export async function getNotificationChannels(request, reply) {
  return reply.list({ data: await listNotificationChannels(request.user.id) });
}

export const getNotificationChannelsSchema = createSchema(channelSetting)
  .meta({
    tags: TAGS,
    summary: 'List the channels of notifications that are on, as the user has each',
    description: 'The switches of a page of settings: a channel the user may mute is muted by the flag of the profile named after it (isEmailMuted, isSmsMuted, isTelegramMuted), which PATCH /api/v1/users/me changes',
  })
  .response(HTTP_STATUS.OK, { data: CHANNEL_SETTING_FIELDS, format: 'array' })
  .defaultResponses()
  .build();

export async function putNotificationRead(request, reply) {
  await markNotificationRead({ userId: request.user.id, id: request.params.id });

  return reply.noContent();
}

export const putNotificationReadSchema = createSchema(notificationSchema)
  .meta({
    tags: TAGS,
    summary: 'Mark a notification of the user read',
    description: `${INBOX_RULE}: any other id answers 404. One read already keeps the moment it was read at`,
  })
  .params(['id'])
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();

export async function putNotificationsRead(request, reply) {
  await markAllNotificationsRead(request.user.id);

  return reply.noContent();
}

export const putNotificationsReadSchema = createSchema(notificationSchema)
  .meta({
    tags: TAGS,
    summary: 'Mark every notification of the user read',
    description: `${INBOX_RULE}. Those read already keep the moment they were read at`,
  })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();
