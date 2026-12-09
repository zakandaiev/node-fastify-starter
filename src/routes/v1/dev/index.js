import * as controller from './controller.js';

const PUBLIC = Object.freeze({ auth: false });

export default async function useDevRoutes(fastify) {
  if (!fastify.config.app.isDev) {
    return false;
  }

  fastify.get('/notifications/:type', { schema: controller.getNotificationPreviewSchema, security: PUBLIC }, controller.getNotificationPreview);
  fastify.get('/notifications/:type/email', { schema: controller.getNotificationEmailSchema, security: PUBLIC }, controller.getNotificationEmail);

  return true;
}
