import { createSchema } from '#core/schema/create-schema.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '#modules/notifications/notifications.service.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as notificationSchema from '#schemas/entity/notification.js';

const TAGS = Object.freeze(['Notifications']);

const INBOX_RULE = 'The notifications of the web channel the user has: an email, a notification of another user and one of a type this version of the server has no template for are not among them';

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
