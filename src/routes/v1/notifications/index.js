import { findNotificationProvider, readProviderSettings } from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import * as controller from './controller.js';

const OWN = Object.freeze({ auth: true });

const PUSH_PATH = `/${NOTIFICATION_CHANNEL.PUSH}`;

export default async function useNotificationRoutes(fastify) {
  fastify.get('/', { schema: controller.getNotificationsSchema, security: OWN }, controller.getNotifications);
  fastify.get('/channels', { schema: controller.getNotificationChannelsSchema, security: OWN }, controller.getNotificationChannels);

  // A HEAD twin would end the answer while the stream goes on; compress would hold its events back.
  fastify.get('/stream', {
    schema: controller.getNotificationStreamSchema,
    security: { auth: true, rateLimit: fastify.config.rateLimit.routes.stream },
    compress: false,
    exposeHeadRoute: false,
  }, controller.getNotificationStream);
  fastify.put('/read', { schema: controller.putNotificationsReadSchema, security: OWN }, controller.putNotificationsRead);
  fastify.put('/:id/read', { schema: controller.putNotificationReadSchema, security: OWN }, controller.putNotificationRead);

  const fcm = readProviderSettings(fastify.config, findNotificationProvider(NOTIFICATION_PROVIDER.FCM));
  const webPush = readProviderSettings(fastify.config, findNotificationProvider(NOTIFICATION_PROVIDER.WEBPUSH));

  if (fcm !== null) {
    fastify.put(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.FCM}`, { schema: controller.putPushFcmSchema, security: OWN }, controller.putPushFcm);
  }

  if (webPush !== null) {
    fastify.get(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.WEBPUSH}`, { schema: controller.getPushWebPushSchema, security: OWN }, controller.getPushWebPush);
    fastify.put(`${PUSH_PATH}/${NOTIFICATION_PROVIDER.WEBPUSH}`, { schema: controller.putPushWebPushSchema, security: OWN }, controller.putPushWebPush);
  }

  fastify.delete(PUSH_PATH, { schema: controller.deletePushSchema, security: OWN }, controller.deletePush);
}
