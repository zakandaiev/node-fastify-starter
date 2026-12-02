import {
  getNotificationChannels,
  getNotificationChannelsSchema,
  getNotifications,
  getNotificationsSchema,
  getNotificationStream,
  getNotificationStreamSchema,
  putNotificationRead,
  putNotificationReadSchema,
  putNotificationsRead,
  putNotificationsReadSchema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });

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
}
