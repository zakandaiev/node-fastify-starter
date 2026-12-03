# 25. Scopes as resource:action

## Status

Accepted

## Context

An admin panel needs rights finer than "admin or not", checked on every request without a read of the database, and a
way to give a set of people the same rights.

## Decision

- A scope is `resource:action` (`users:read`, `groups:manage`); `<resource>:*` grants every action of its resource, and
  the flag `is_superadmin` of a group grants `*`. The catalog is code: `SCOPE_CATALOG` of `src/enums/scope.js`.
- A user holds the scopes of their groups, written into the access token at the sign-in and at every refresh. A route
  names the actions it takes: `scopes: ['users:read', 'users:manage']` takes either, `[['a', 'b']]` both.
- A write to groups or users reads the rights of its actor from the database again (`assertActorHolds()`): nobody
  grants a scope they lack or manages a user who holds more. An API key holds action codes, and a write by it is judged
  by those of them its user still holds.

## Consequences

- A change of groups reaches a user at the next refresh, within 10 minutes, or at once when their sessions are revoked.
- A new action is a new code of the catalog; a code removed from it stays in `group_scopes` and in tokens until a
  migration removes it.
