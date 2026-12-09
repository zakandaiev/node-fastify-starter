function readCacheRedis(env) {
  if (!env.APP_CACHE_REDIS_HOST) {
    return null;
  }

  return Object.freeze({
    host: env.APP_CACHE_REDIS_HOST,
    port: env.APP_CACHE_REDIS_PORT,
    username: env.APP_CACHE_REDIS_USER ?? null,
    password: env.APP_CACHE_REDIS_PASSWORD ?? null,
  });
}

export function createRedisConfig(env) {
  return Object.freeze({
    host: env.APP_REDIS_HOST,
    port: env.APP_REDIS_PORT,
    username: env.APP_REDIS_USER ?? null,
    password: env.APP_REDIS_PASSWORD ?? null,

    cache: readCacheRedis(env),

    // Two deployments that share a Redis must not share the name of their database either: they would read each other's
    // cache, table versions and sessions.
    keyPrefix: `${env.APP_NAME}:${env.APP_DATABASE_NAME}:`,

    connectTimeout: '10s',
    commandTimeout: '1s',

    // Without it ioredis keeps a Redis that hangs "ready", and every command waits the whole commandTimeout until TCP
    // keepalive gives up, in minutes.
    socketTimeout: '2s',

    // ioredis counts the attempts from the last "ready": a linear step with a low ceiling, so a Redis that is back
    // is not left unused for minutes.
    reconnectStep: '0.5s',
    reconnectMaxDelay: '5s',

    // Also how long the wait for a Redis that loads its data may hold a process that is closing.
    loadingRetryMaxDelay: '1s',

    failureLogWindow: '1m',
  });
}
