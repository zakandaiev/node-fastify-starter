# 27. An outbox in the database and a worker without Fastify

## Status

Accepted

## Context

Mail and other work that follows an event must leave the request, survive the death of a process, and never go out for
an event that rolled back.

## Decision

- Background work is a row written in the transaction of its event: `notify()` writes `notifications`, `enqueueTask()`
  writes `tasks`, both throw outside a transaction, and a `dedup_key` makes a repeated event write nothing while its
  rows are kept.
- Redis only wakes the worker after the commit; the worker also polls every 15 s (`config.worker.pollInterval`). An
  inbox row wakes the user's streams the same way, which read it from the table.
- The worker (`npm run start:worker`) loads no Fastify. It claims up to 10 rows with `FOR UPDATE SKIP LOCKED` for a
  lease of 10 minutes, waits `1m`, `5m`, `15m`, `1h`, then `6h` (±20 %) after a failure, and fails a row after 6
  attempts, with an alert.

## Consequences

- An event that rolls back sends nothing; a committed one is sent at least once, even when a process dies.
- A new type ships to the worker one release before the API writes it; `outbox.stuck_check` reports a row nobody takes.
- [RECIPES.md](../RECIPES.md#add-a-notification-type) adds a type of notification.
