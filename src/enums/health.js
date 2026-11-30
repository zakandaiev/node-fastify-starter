export const HEALTH_CHECK = Object.freeze({
  MARIADB: 'mariadb',
  REDIS: 'redis',
  CACHE_REDIS: 'cache-redis',
  MIGRATION: 'migration',
  SCHEDULER: 'scheduler',
});

export const HEALTH_CHECK_STATUS = Object.freeze({
  READY: 'ready',
  DOWN: 'down',
  TIMEOUT: 'timeout',
});

export const HEALTH_STATUS = Object.freeze({
  HEALTHY: 'healthy',
  DEGRADED: 'degraded',
  UNHEALTHY: 'unhealthy',
});
