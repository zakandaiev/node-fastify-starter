# 34. Registries for providers, channels and storage

## Status

Accepted

## Context

Deployments differ in how people sign in, where alerts go, how notifications travel and where files live. Adding one of
these must not change the code that uses them.

## Decision

- What varies is a record in a registry, behind a small contract the shared code calls without naming a record:
  providers in `src/config/oauth.js`, `ALERT_CHANNELS`, `NOTIFICATION_CHANNELS`, `NOTIFICATION_PROVIDERS` (who sends a
  channel's messages: in the order of its failover, or for push the one each device registered with) and
  `STORAGE_DRIVERS` in `src/core/`.
- A provider or a channel is on when its settings are there, and several may be on at once; the `web` channel of
  notifications always is. The storage is the driver `config.upload.storage.driver` names (`local`, or `s3` once a
  bucket is set).
- What a module adds takes the same shape: `NOTIFICATION_TEMPLATES`, `TASK_HANDLERS`, `JOB_HANDLERS` (a module's
  handlers join them in `src/modules/handlers.js`), `HEALTH_CHECK`.

## Consequences

- A new provider is a record and its variables (a push provider also the route its devices register by), an alert
  channel a record with its `render()` and its settings, a storage an adapter with `put`, `get`, `delete`, `exists`,
  `list` and `url`.
- What a record needs beyond the contract lives in the record, not in the shared code, except for push.
- [RECIPES.md](../RECIPES.md) adds a provider, an alert channel and an SMS provider step by step.
