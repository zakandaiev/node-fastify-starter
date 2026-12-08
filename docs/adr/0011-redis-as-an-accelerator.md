# 11. Redis as an accelerator, never the source of truth

## Status

Accepted

## Context

Redis can restart, evict keys, fail over to a replica that lags, or be down; whatever it alone holds is lost with it.

## Decision

- MariaDB holds the truth. Redis 8 (`ioredis`) holds only what the app can lose: the query cache, rate limit counters,
  session marks, the dedupe and throttle of alerts, idempotency records, the wakes of the worker and of the streams,
  and the message of revoked sessions.
- The API and the worker start without Redis. Every call goes through `runRedisSafely()`, which returns `REDIS_FAILURE`
  instead of throwing, and a command is cut after `config.redis.commandTimeout` (1 s).
- Every key starts with `<APP_NAME>:<APP_DATABASE_NAME>:`. The main Redis runs with `maxmemory-policy noeviction`, and
  an optional cache Redis of its own (`APP_CACHE_REDIS_*`) with a `volatile-*` policy.

## Consequences

- An outage costs speed and reads of the database, not sessions or work: rate limits and the dedupe of alerts then hold
  per process, the worker finds new rows at its poll, and a stream gets them at its catch-up.
- Two deployments may share a Redis only when their `APP_NAME` or their database name differs.
