import {
  getNotificationChannels,
  getNotificationChannelsSchema,
  getNotifications,
  getNotificationsSchema,
  putNotificationRead,
  putNotificationReadSchema,
  putNotificationsRead,
  putNotificationsReadSchema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });

export default async function useNotificationRoutes(fastify) {
  fastify.get('/', { schema: getNotificationsSchema, security: OWN }, getNotifications);
  fastify.get('/channels', { schema: getNotificationChannelsSchema, security: OWN }, getNotificationChannels);
  fastify.put('/read', { schema: putNotificationsReadSchema, security: OWN }, putNotificationsRead);
  fastify.put('/:id/read', { schema: putNotificationReadSchema, security: OWN }, putNotificationRead);
}
