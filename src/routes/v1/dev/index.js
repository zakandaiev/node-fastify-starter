import {
  getNotificationEmail,
  getNotificationEmailSchema,
  getNotificationPreview,
  getNotificationPreviewSchema,
} from './controller.js';

const PUBLIC = Object.freeze({ auth: false });

// Dev mode only: in prod the folder registers nothing, and its paths are the 404 of any unknown path.
export default async function useDevRoutes(fastify) {
  if (!fastify.config.app.isDev) {
    return false;
  }

  fastify.get('/notifications/:type', { schema: getNotificationPreviewSchema, security: PUBLIC }, getNotificationPreview);
  fastify.get('/notifications/:type/email', { schema: getNotificationEmailSchema, security: PUBLIC }, getNotificationEmail);

  return true;
}
