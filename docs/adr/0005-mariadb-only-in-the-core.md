# 5. MariaDB only in the core

## Status

Accepted

## Context

The core leans on what one server gives: a native `UUID` type, `INSERT … RETURNING`, `SKIP LOCKED`, a time limit per
statement and a Unicode collation that ignores case and accents. Its lexer, migrations and tests follow one dialect.

## Decision

- The core supports MariaDB 12.3 LTS or newer, through `mysql2`. MySQL and PostgreSQL are not supported.
- `db.verify()`, run by `src/server.js` and `src/worker.js` before they take work, refuses a `sql_mode` with
  `ANSI_QUOTES` and anything but MariaDB 12.3 or newer; every session runs in UTC, without `NO_BACKSLASH_ESCAPES` and
  `EMPTY_STRING_IS_NULL`.

## Consequences

- A server that does not fit stops the start with its reason, before the port opens.
- `docker-compose.yml` and the CI run `mariadb:12.3.4`.
