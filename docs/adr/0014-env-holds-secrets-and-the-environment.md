# 14. env holds secrets and the environment, never switches

## Status

Accepted

## Context

A release should behave the same on every deployment, and a missing or mistyped variable should stop the start instead
of silently turning a feature off.

## Decision

- Every variable starts with `APP_` and holds a secret or a fact of the environment (`APP_MODE`, addresses, ports, admin
  emails). Limits, TTLs, sizes and windows are constants of `src/config/`, a duration written with its unit (`'10m'`).
- There is no `*_ENABLE` switch: a capability is on when its settings are there (both credentials of a provider, the
  address of an alert channel, `APP_SMTP_*`, `APP_CACHE_REDIS_*`, `APP_HEALTH_PORT`), and half of a set stops the start.
- `APP_MODE` is `prod` by default; `dev` adds readable logs, Swagger, the stack of a server error, the dev routes and
  sign-in, `migrate:fresh` and `public/`. `Secure` cookies follow `APP_PROTOCOL` (`https` by default), not the mode.

## Consequences

- `initEnv()` reads `.env` with `process.loadEnvFile()` (a variable of the process wins), checks it against a JSON
  Schema and lists every problem at the start; no npm script passes `--env-file`.
- A limit changes in `src/config/` and ships with a release; a deployment changes secrets and addresses only.
