import { findNotificationProvider, readProviderSettings } from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import {
  deletePush,
  deletePushSchema,
  getNotificationChannels,
  getNotificationChannelsSchema,
  getNotifications,
  getNotificationsSchema,
  getNotificationStream,
  getNotificationStreamSchema,
  getPushWebPush,
  getPushWebPushSchema,
  putNotificationRead,
  putNotificationReadSchema,
  putNotificationsRead,
  putNotificationsReadSchema,
  putPushFcm,
  putPushFcmSchema,
  putPushWebPush,
  putPushWebPushSchema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });

const PUSH_PATH = `/${NOTIFICATION_CHANNEL.PUSH}`;

export default async function useNotificationRoutes(fastify) {
  fastify.get('/', { schema: getNotificationsSchema, security: OWN }, getNotifications);
  fastify.get('/channels', { schema: getNotificationChannelsSchema, security: OWN }, getNotificationChannels);

  // A HEAD twin would end the answer while the stream goes on; compress would hold its events back.
  fastify.get('/stream', {
    schema: getNotificationStreamSchema,
    security: { auth: true, rateLimit: fastify.config.rateLimit.routes.stream },
    compress: false,
    exposeHeadRoute: false,
  }, getNotificationStream);
  fastify.put('/read', { schema: putNotificationsReadSchema, security: OWN }, putNotificationsRead);
  fastify.put('/:id/read', { schema: putNotificationReadSchema, security: OWN }, putNotificationRead);

  const fcm = readProviderSettings(fastify.config, findNotificationProvider(NOTIFICATION_PROVIDER.FCM));
  const webPush = readProviderSettings(fastify.config, findNotificationProvider(NOTIFICATION_PROVIDER.WEBPUSH));

  // A device registers with the provider that gave it its token: without the settings of a provider its routes are the
  // 404 of an unknown path. The removal stays, whatever the server sends through.
  if (fcm !== null) {
    fastify.put(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.FCM}`, { schema: putPushFcmSchema, security: OWN }, putPushFcm);
  }

  if (webPush !== null) {
    fastify.get(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.WEBPUSH}`, { schema: getPushWebPushSchema, security: OWN }, getPushWebPush);
    fastify.put(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.WEBPUSH}`, { schema: putPushWebPushSchema, security: OWN }, putPushWebPush);
  }

  fastify.delete(PUSH_PATH, { schema: deletePushSchema, security: OWN }, deletePush);
}
