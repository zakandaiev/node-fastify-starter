import { PUSH_TOKEN_MAX_LENGTH } from '#core/notification/push-subscription.js';
import { openEventStream } from '#core/realtime/event-stream.js';
import { createSchema } from '#core/schema/create-schema.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { SCHEMA_FORMAT } from '#enums/schema-format.js';
import {
  listNotificationChannels,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationFeed,
  readWebPushKey,
  registerPushDevice,
  registerWebPushDevice,
  removePushDevice,
} from '#modules/notifications/notifications.service.js';
import { enumOf, text } from '#schemas/common/field.js';
import * as cursorPaginationSchema from '#schemas/common/cursor-pagination.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { UUID_LENGTH } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import { WEB_PUSH_AUTH_LENGTH, WEB_PUSH_KEY_LENGTH } from '#utils/web-push.js';

const TAGS = Object.freeze(['Notifications']);

const INBOX_RULE = 'The notifications of the web channel the user has: an email, a notification of another user and one of a type this version of the server has no template for are not among them';

const channelSetting = freezeDeep({
  properties: {
    channel: enumOf(Object.values(NOTIFICATION_CHANNEL), 'Channel'),
    isMutable: { type: 'boolean', description: 'The user may mute it by the flag of the profile named after it; the inbox has none' },
    isMuted: { type: 'boolean', description: 'Muted by the user: the notifications they may silence skip it; security notices and codes still go' },
    isReachable: { type: 'boolean', description: 'A notification reaches the user there now: the inbox always; push by any device of a live session; another channel by a confirmed contact the app sends to, a linked chat of Telegram whose bot is not blocked among them' },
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
    description: 'The switches of a page of settings: a channel the user may mute is muted by the flag of the profile named after it (isEmailMuted, isSmsMuted, isTelegramMuted, isPushMuted), which PATCH /api/v1/users/me changes',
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

// A registration token of FCM or a Firebase installation ID holds no "/": the endpoint of a Web Push subscription never
// passes for one.
const FCM_TOKEN_PATTERN = '^[A-Za-z0-9_:-]+$';

const pushDevice = freezeDeep({
  properties: {
    token: {
      ...text('The registration token the Firebase SDK gives the app on the device', { maxLength: PUSH_TOKEN_MAX_LENGTH }),
      pattern: FCM_TOKEN_PATTERN,
    },
  },
  example: {
    token: 'dKz8Lq3sTe2pYxV0hN7wQm:APA91bHq0yC5xV2nR8tL1mK4pW9sZ3dF6gJ0hB7vN2cX5kM8qT1rY4uI7oP0aS3dF6gH9jK2lZ5xC8vB1nM4qW7eR0tY3uI6oP9aS2dF5gH8jK1lZ4x',
  },
});

const PUSH_RULE = 'A device gets the pushes of its user while the session it was registered under lives';

export async function putPushFcm(request, reply) {
  await registerPushDevice({
    userId: request.user.id,
    sessionId: request.session.id,
    provider: NOTIFICATION_PROVIDER.FCM,
    token: request.body.token,
  });

  return reply.noContent();
}

export const putPushFcmSchema = createSchema(pushDevice)
  .meta({
    tags: TAGS,
    summary: 'Register the device of the session for pushes through FCM',
    description: `${PUSH_RULE}: the app registers it after every sign-in and on every start while it may show notifications, as a new sign-in on the same device gets nothing until it does. A token another session held moves here. There only while the server sends through FCM`,
  })
  .body(['token'], { required: ['token'] })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();

function webPushKey(description) {
  return {
    type: 'string',
    maxLength: WEB_PUSH_KEY_LENGTH,
    format: SCHEMA_FORMAT.WEB_PUSH_KEY,
    description,
  };
}

const webPushSubscription = freezeDeep({
  properties: {
    endpoint: text('The endpoint of the subscription, as PushSubscription.toJSON() gives it: an https address of the push service of the browser', {
      maxLength: PUSH_TOKEN_MAX_LENGTH,
    }),
    keys: {
      type: 'object',
      description: 'The keys of the subscription, as PushSubscription.toJSON() gives them',
      properties: {
        p256dh: webPushKey('The public key of the browser the pushes are encrypted to: an uncompressed point of P-256 in base64url'),
        auth: {
          type: 'string',
          maxLength: WEB_PUSH_AUTH_LENGTH,
          format: SCHEMA_FORMAT.WEB_PUSH_AUTH,
          description: 'The secret of the browser the pushes are encrypted with: 16 bytes in base64url',
        },
      },
      required: ['p256dh', 'auth'],
      additionalProperties: false,
    },
    applicationServerKey: webPushKey('The key the subscription was made for: its options.applicationServerKey in base64url, without padding'),
    publicKey: webPushKey('The key of the app, the applicationServerKey of PushManager.subscribe(): an uncompressed point of P-256 in base64url'),
  },
  example: {
    endpoint: 'https://fcm.googleapis.com/fcm/send/dKz8Lq3sTe2:APA91bHq0yC5xV2nR8tL1mK4pW9sZ3dF6gJ0hB7vN2cX5kM8qT1rY4uI7oP0aS3dF6gH9jK2lZ5xC8vB1nM4q',
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
    applicationServerKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    publicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  },
});

const WEB_PUSH_FIELDS = Object.freeze(['endpoint', 'keys', 'applicationServerKey']);

const WEB_PUSH_RULE = 'There only while the server sends through Web Push';

export async function getPushWebPush(request, reply) {
  return reply.ok(readWebPushKey());
}

export const getPushWebPushSchema = createSchema(webPushSubscription)
  .meta({
    tags: TAGS,
    summary: 'Give the key of the app a browser subscribes to its pushes with',
    description: `On every load the page compares it with options.applicationServerKey of its subscription, in base64url: when they differ, it unsubscribes, subscribes again with this key and registers the new subscription by PUT. ${WEB_PUSH_RULE}`,
  })
  .response(HTTP_STATUS.OK, { data: ['publicKey'] })
  .defaultResponses()
  .build();

export async function putPushWebPush(request, reply) {
  const { endpoint, keys, applicationServerKey } = request.body;

  await registerWebPushDevice({
    userId: request.user.id,
    sessionId: request.session.id,
    endpoint,
    keys,
    applicationServerKey,
  });

  return reply.noContent();
}

export const putPushWebPushSchema = createSchema(webPushSubscription)
  .meta({
    tags: TAGS,
    summary: 'Register the browser of the session for pushes through Web Push',
    description: `${PUSH_RULE}: the page registers its subscription after every sign-in and on every load while it may show notifications. One made for another key than GET /push/webpush gives is 409 PUSH_KEY_MISMATCH, and an endpoint another session holds moves here only with the auth secret it was made with, else 409 CONTACT_TAKEN: on either 409 the page unsubscribes, subscribes again with the key of GET /push/webpush and registers anew. A subscription of a push service the server does not send to is 422 with those it does. ${WEB_PUSH_RULE}`,
  })
  .body(WEB_PUSH_FIELDS, { required: WEB_PUSH_FIELDS })
  .response(HTTP_STATUS.NO_CONTENT)
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.PUSH_KEY_MISMATCH, ERROR_CODE.CONTACT_TAKEN] })
  .defaultResponses()
  .build();

export async function deletePush(request, reply) {
  await removePushDevice({ userId: request.user.id, sessionId: request.session.id });

  return reply.noContent();
}

export const deletePushSchema = createSchema(pushDevice)
  .meta({
    tags: TAGS,
    summary: 'Stop the pushes to the device of the session',
    description: `${PUSH_RULE}: the device of this session gets no more, those of the other sessions of the user still do; 204 without one too. With isPushMuted, which PATCH /api/v1/users/me changes, the notifications the user may silence skip every device; security notices still go`,
  })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();
