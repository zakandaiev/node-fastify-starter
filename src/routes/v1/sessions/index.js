import * as controller from './controller.js';

export default async function useSessionRoutes(fastify) {
  fastify.get('/', {
    schema: controller.getSessionsSchema,
    security: { auth: true },
  }, controller.getSessions);

  fastify.delete('/', {
    schema: controller.deleteSessionsSchema,
    security: { auth: true },
  }, controller.deleteSessions);

  fastify.delete('/:id', {
    schema: controller.deleteSessionSchema,
    security: { auth: true },
  }, controller.deleteSession);
}
