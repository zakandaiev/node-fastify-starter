export function createWorkerConfig(env) {
  return Object.freeze({
    healthPort: env.APP_HEALTH_PORT ?? null,

    // A wake rides Redis pub/sub, which loses its messages while Redis is down.
    pollInterval: '15s',

    batchSize: 10,
    lease: '10m',

    clockSkew: '5s',

    backoff: Object.freeze(['1m', '5m', '15m', '1h', '6h']),
    backoffSpread: 0.2,

    maxAttempts: 6,

    stuckAfter: '15m',

    cacheRetryInterval: '30s',

    // Above config.db.transactionTimeout, so a batch under way ends.
    stopTimeout: '40s',
  });
}
