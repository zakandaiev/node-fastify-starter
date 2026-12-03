import {
  deleteApiKey,
  deleteApiKeySchema,
  getApiKeys,
  getApiKeysSchema,
  postApiKey,
  postApiKeySchema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });

// Each create sends an email and a message of Telegram: it counts as a sign-in does. No idempotency: a replay would keep
// the key in Redis for config.idempotency.ttl. None of them takes a key: a key never makes or ends one.
export default async function useApiKeyRoutes(fastify) {
  fastify.get('/', { schema: getApiKeysSchema, security: OWN }, getApiKeys);
  fastify.post('/', { schema: postApiKeySchema, security: { auth: true, rateLimit: fastify.config.rateLimit.routes.auth } }, postApiKey);
  fastify.delete('/:id', { schema: deleteApiKeySchema, security: OWN }, deleteApiKey);
}
