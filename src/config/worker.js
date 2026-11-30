export function createWorkerConfig(env) {
  return Object.freeze({
    // The health server of the worker is on when its port is set, null otherwise.
    healthPort: env.APP_HEALTH_PORT ?? null,

    // A look for due rows without a wake: the wake rides pub/sub, which loses its messages while Redis is down.
    pollInterval: '15s',

    // The rows one claim takes, and how long it holds them: the row of a worker that died or hung goes back to the
    // others once its lease ends.
    batchSize: 10,
    lease: '10m',

    // How far back the clock of the database may step, as NTP or a moved machine steps it: a row due now is written due
    // that long ago, so a claim right after such a step still takes it.
    clockSkew: '5s',

    // The wait after the Nth failed attempt, the last one repeated, each moved by up to backoffSpread of itself either
    // way: the rows that failed together do not come back together.
    backoff: Object.freeze(['1m', '5m', '15m', '1h', '6h']),
    backoffSpread: 0.2,

    // The attempts a row has, the one of its claim counted, before it fails for good.
    maxAttempts: 6,

    // A row left this long after it was due, or after the end of its lease, is reported by the job outbox.stuck_check of
    // config.schedule.
    stuckAfter: '15m',

    // A worker writes and never reads a cached table: a bump of a version that failed waits for this timer, not for
    // a read of its own.
    cacheRetryInterval: '30s',

    // How long a stop waits for the scheduler and the loop: longer than config.db.transactionTimeout, so a batch under
    // way ends; past it the database closes under what hangs on a server that has gone silent.
    stopTimeout: '40s',
  });
}
