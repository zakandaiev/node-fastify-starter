# 8. Time in UTC, as DATETIME(3)

## Status

Accepted

## Context

A server, a database, a container and a laptop each have a time zone, a date without a zone is read in the local one,
and the processes of a deployment need one clock for leases, slots and ages.

## Decision

- Every process runs in UTC (`src/config/env.js` sets `TZ`, the image `ENV TZ=UTC`), and a moment is stored as
  `DATETIME(3)` in UTC; every table of the app has `created_at` and `updated_at`.
- The API takes a moment in the format `date-time-utc` only (ISO 8601 that ends with `Z` or `+00:00`), answers `422` to
  one without a zone, and sends `YYYY-MM-DDTHH:mm:ss.sssZ`.
- A time several processes share (a lease, a backoff, a slot) comes from the clock of the database:
  `CURRENT_TIMESTAMP(3)` in SQL, `now()` of `#core/db/index.js` in code.

## Consequences

- Code handles a date as a `Date` in UTC, through `#utils/date.js` and `Intl`, and never parses one without a zone.
- A frontend sends UTC and shows its user's zone; `users.timezone` shapes the text of notifications only.
