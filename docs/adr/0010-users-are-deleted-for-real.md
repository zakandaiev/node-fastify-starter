# 10. Users are deleted for real

## Status

Accepted

## Context

A person who deletes their account expects their data to go, while the record of who did what must read the same after.

## Decision

- `DELETE /api/v1/users/me` and `DELETE /api/v1/users/:id` delete the row; identities, memberships, sessions,
  notifications and tasks go with it (`ON DELETE CASCADE`). No table of the core has `deleted_at`.
- A deletion is no ban: whoever signs in again gets a new, empty account. `POST /api/v1/users/:id/block` keeps a person
  out.
- `audit_logs.actor_id` has no foreign key, so the id of an actor outlives them; an audit record holds no email or name
  of a person, but keeps the IP of the request.

## Consequences

- No query filters out deleted rows.
- The file of a deleted row is removed after the commit; one left behind goes with the job `storage.cleanup`.
