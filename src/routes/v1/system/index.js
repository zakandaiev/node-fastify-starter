import * as controller from './controller.js';

export default async function useSystemRoutes(fastify) {
  fastify.get('/ping', {
    schema: controller.pingSchema,
    security: { auth: false },
  }, controller.ping);
}
