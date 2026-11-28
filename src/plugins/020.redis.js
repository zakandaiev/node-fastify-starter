import { closeRedisAfterAlerts } from '#core/alert/index.js';
import { createContext } from '#core/context/index.js';
import { createRedisClients } from '#core/redis/index.js';
import fp from 'fastify-plugin';

// The clients open no connection until the entrypoint calls connect(), so the app is built without Redis.
async function useRedis(fastify) {
  const clients = createRedisClients(fastify.config.redis, { log: fastify.log });
  const { redis, cacheRedis } = clients;

  fastify.decorate('redis', redis);
  fastify.decorate('cacheRedis', cacheRedis);
  fastify.context = createContext({ ...fastify.context, redis, cacheRedis });
  fastify.addHook('onClose', () => closeRedisAfterAlerts(clients));
}

export default fp(useRedis, { name: 'redis' });
