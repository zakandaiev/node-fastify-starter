# 26. Rate limits keyed by the user

## Status

Accepted

## Context

An office or a mobile network puts many people behind one address, and a limit per address throttles all of them for
the sake of one. A limit per user needs a key nobody can forge.

## Decision

- `@fastify/rate-limit` counts in Redis, or in the memory of the process while Redis is down. The key is `user:<id>`
  from a verified access token, or `ip:<address>` for a guest, an IPv6 address cut to its `/64`.
- `src/config/rate-limit.js` allows a guest 100 requests a minute and a user 300, and bans past 30 over the limit in one
  window. A route with `security.rateLimit` counts apart: the sign-in, the Mini App sign-in, the refresh and the dev
  sign-in take `routes.auth`, 10 a minute.
- The limiter runs in `onRequest`, before the guard, or in `preValidation` for a route keyed by its body (`bodyKey`),
  once the body is parsed: the Mini App sign-in counts by the Telegram user of a verified `initData` and the address. A
  `429 RATE_LIMIT_ERROR` carries `Retry-After`.

## Consequences

- People behind one address do not share a limit, and a guest cannot spend the limit of a user.
- `/health/live`, the files of `/upload/`, the webhooks (their signature or secret is the gate) and the requests of the
  own network are not limited.
