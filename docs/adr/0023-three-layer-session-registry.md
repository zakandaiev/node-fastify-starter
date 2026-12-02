# 23. A registry of live sessions in three layers

## Status

Accepted

## Context

A signed access token stays valid until it ends, yet a sign-out, a block or a theft must end its session at once on
every process, also while Redis is down, without a query to the database on every request.

## Decision

- Once the signature checks out, the guard asks whether the session (`sid`) is alive: the memory of the process (2 s for
  a live one), then the mark `session:<sid>` in Redis (`1` alive, `0` revoked), then the row of `sessions`.
- A revocation writes `revoked_at`; after the commit it writes the mark `0` and publishes on `auth:revoke`, which every
  process hears. The mark `1` is written only with `NX`, so it never covers a `0`.
- When neither Redis nor the database can answer, the request is a `503`, not a `401`.

## Consequences

- Every process refuses a revoked session at once, or within the 2 seconds of its memory, and closes its streams and
  sockets.
- Block or delete a user only through the API, which revokes the sessions: a change in SQL leaves live marks in Redis
  until they end, up to the 10 minutes of an access token.
- A revocation made while Redis is away may leave an old mark `1` there, which other processes trust until it ends.
