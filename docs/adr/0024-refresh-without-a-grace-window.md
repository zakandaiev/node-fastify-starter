# 24. Refresh without a grace window

## Status

Accepted

## Context

A refresh token is replaced at every use. The server can tell a stolen copy from the real one only if a replaced token
never works again: the owner and the thief cannot both hold the current one.

## Decision

- `POST /api/v1/auth/refresh` takes a token that is no longer current for a theft: it revokes the session, writes the
  audit `session.refresh_replay`, sends the alert `Refresh token replay` and answers `401 SESSION_REVOKED`.
- The current token is rotated by one conditional `UPDATE`. Of two refreshes that race with one token, the loser gets a
  quiet `401 AUTHENTICATION_ERROR`; refreshes of one token in one process share one flight.

## Consequences

- An answer of a refresh lost on its way, then a retry with the old cookie, ends the session: nothing may repeat
  `POST /api/v1/auth/refresh` by itself, no HTTP client, no service worker, no proxy.
- The frontend refreshes once for all its tabs, under a Web Lock ([FRONTEND.md](../FRONTEND.md)).
