# 16. Every route declares its security and its response

## Status

Accepted

## Context

An endpoint added without a guard is open to anyone, and one that answers a row as it is sends every column the query
read. Both are easy to miss in a review.

## Decision

- Every route under `/api` and `/health` has `security`: `{ auth: false }` with an optional `crossSiteOrigins` when
  public, `{ auth: true }` with optional `scopes`, `idempotency` and `apiKey` when guarded, and an optional `rateLimit`
  and `captcha` in either.
- Every such route has a `schema.response` with a typed `data` for each 2xx but `204`; `{}`,
  `additionalProperties: true` and a `$ref` are not typed, and free JSON is declared with `json()`. A socket route has
  none: `defineSocket()` requires a typed `200` for each of its messages and events instead.
- `core/schema/route.js` checks both as the route is declared, and that the params schema names each `:name` of the
  path, so a malformed id is a `404`; a route that breaks them stops the start. `auth`, `scopes` and `captcha` run in
  `onRequest`, before the body is read.

## Consequences

- A forgotten guard is an error at the start, not an open endpoint, and a field leaves only once its schema names it.
- An object of another user answers `404`, never `403`: its owner is a `user_id` condition in the `WHERE`.
