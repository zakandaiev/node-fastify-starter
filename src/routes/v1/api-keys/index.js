import * as controller from './controller.js';

const OWN = Object.freeze({ auth: true });

// No idempotency: a replay would keep the key in Redis for config.idempotency.ttl. None of them takes a key: a key
// never makes or ends one.
export default async function useApiKeyRoutes(fastify) {
  fastify.get('/', { schema: controller.getApiKeysSchema, security: OWN }, controller.getApiKeys);
  fastify.post('/', { schema: controller.postApiKeySchema, security: { auth: true, rateLimit: fastify.config.rateLimit.routes.auth } }, controller.postApiKey);
  fastify.delete('/:id', { schema: controller.deleteApiKeySchema, security: OWN }, controller.deleteApiKey);
}
