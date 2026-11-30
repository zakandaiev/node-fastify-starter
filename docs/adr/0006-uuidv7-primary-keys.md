# 6. UUIDv7 primary keys in the native UUID type

## Status

Accepted

## Context

A row often needs its id before it is inserted: for the log of the request, for the rows that point to it, for an
outbox row of the same transaction. Ids also travel in URLs and in the keys of files.

## Decision

- The key of an entity table is `id UUID NOT NULL DEFAULT UUID_v7()`. The app makes the id with `uuidv7()` of
  `#utils/id.js` and passes it; the default serves SQL seeds and inserts written by hand.
- A link table keys by its pair: `user_groups (user_id, group_id)`.
- An id is written in lower case with hyphens: the field factory `uuid()` refuses other spellings, which the `UUID`
  type would also find, giving one row several addresses.

## Consequences

- Ids sort by the time of their row, and `uuidTimestamp()` reads it back: `storage.cleanup` judges the age of a file
  by its key.
- A path parameter that is not a UUID is a `404`.
- An id tells when its row was made, to the millisecond.
