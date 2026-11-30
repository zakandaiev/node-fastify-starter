# 30. Health as a registry of checks

## Status

Accepted

## Context

An orchestrator needs to know whether a process is alive and may take traffic, and an operator which service failed. A
service the app can live without must not take every instance out of the balancer.

## Decision

- A check is `{ name, isCritical, check({ signal }) }`, named in `HEALTH_CHECK` of `src/enums/health.js`.
  `createHealthRegistry()` serves the API and the health server of the worker (`APP_HEALTH_PORT`).
- `GET /health/live` asks no service, `GET /health/ready` runs every check, and `GET /health/<check>` runs one:
  `mariadb`, `redis`, `cache-redis` (with a cache Redis of its own), `migration`, and `scheduler` on the worker.
- A failure of `mariadb` or `migration`, the critical checks, makes `/health/ready` a `503`; any other makes it
  `degraded`, with a `200`. A check has 2 s (`config.app.healthCheckTimeout`).

## Consequences

- Liveness probes `/health/live`, readiness `/health/ready`; a process under pressure is not ready.
- The text of a failure goes to the log, never into the answer, since it may name the address of a service.
- The image has no `HEALTHCHECK`; `docker-compose.yml` probes `/health/ready` of the API and of the worker (port 4174).
