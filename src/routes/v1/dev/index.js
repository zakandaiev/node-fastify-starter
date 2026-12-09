import {
  getNotificationEmail,
  getNotificationEmailSchema,
  getNotificationPreview,
  getNotificationPreviewSchema,
} from './controller.js';

const PUBLIC = Object.freeze({ auth: false });

export default async function useDevRoutes(fastify) {
  if (!fastify.config.app.isDev) {
    return false;
  }

  fastify.get('/notifications/:type', { schema: getNotificationPreviewSchema, security: PUBLIC }, getNotificationPreview);
  fastify.get('/notifications/:type/email', { schema: getNotificationEmailSchema, security: PUBLIC }, getNotificationEmail);

  return true;
}
