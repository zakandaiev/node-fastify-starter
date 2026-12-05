import { openEventStream } from '#core/realtime/event-stream.js';
import { createSchema } from '#core/schema/create-schema.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import {
  listNotificationChannels,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationFeed,
} from '#modules/notifications/notifications.service.js';
import { enumOf } from '#schemas/common/field.js';
import * as cursorPaginationSchema from '#schemas/common/cursor-pagination.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { UUID_LENGTH } from '#utils/id.js';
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

export const getNotificationsSchema = createSchema(notificationSchema, cursorPaginationSchema)
  .meta({
    tags: TAGS,
    summary: 'List the notifications of the user, the newest first',
    description: `${INBOX_RULE}. Each is written at the read in the language of the profile of the user, and names a moment in the time zone of the profile`,
  })
  .query(['isRead', 'sort', 'limit', 'cursor'])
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

// An event of the stream is a notification as the list gives it: the schema of the list is its filter.
const NOTIFICATION_ITEM = freezeDeep({ type: 'object', properties: notificationSchema.properties });

const STREAM_EVENTS = [
  `${REALTIME_EVENT.NOTIFICATION}: a new notification, its id that of the notification and its data the item of the list`,
  `${REALTIME_EVENT.RESET}: the stream cannot tell what was missed, read the list again`,
  `${REALTIME_EVENT.CLOSE}: data { code }, the session has ended and the stream will not come back`,
].join('; ');

const STREAM_REQUEST_HEADERS = freezeDeep({
  type: 'object',
  properties: {
    [HEADER.LAST_EVENT_ID]: {
      type: 'string',
      maxLength: UUID_LENGTH,
      description: 'The id of the last event the stream gave, which a browser sends when it opens the stream again: what came after it is sent first',
    },
  },
});

export async function getNotificationStream(request, reply) {
  return openEventStream(request, reply, {
    feed: notificationFeed,
    serialize: reply.compileSerializationSchema(NOTIFICATION_ITEM),
  });
}

export const getNotificationStreamSchema = freezeDeep({
  ...createSchema(notificationSchema)
    .meta({
      tags: TAGS,
      summary: 'Stream the new notifications of the user',
      description: `${INBOX_RULE}. A browser opens it with EventSource and the cookie of its session; every notification made later comes as an event, at least once: a reconnect may repeat one, told by its id`,
    })
    .response(HTTP_STATUS.OK, {
      mediaType: MEDIA_TYPE.EVENT_STREAM,
      description: `A stream of server-sent events, a comment every config.realtime.heartbeatInterval: ${STREAM_EVENTS}`,
    })
    .defaultResponses()
    .build(),
  headers: STREAM_REQUEST_HEADERS,
});
