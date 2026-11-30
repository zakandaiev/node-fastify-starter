# 7. utf8mb4 with two collations

## Status

Accepted

## Context

A machine string (a token, a status, an email) must compare exactly, while text a person reads sorts and searches best
without regard to case and accents. Columns of different charsets fail on `=` with `Illegal mix of collations`.

## Decision

- Every string column is `utf8mb4`, under one of two collations: `utf8mb4_bin` for machine strings and for contacts
  that identify someone, `utf8mb4_uca1400_ai_ci` for text a person reads, named on its column.
- Every table defaults to `utf8mb4_bin`, so a forgotten collation gives the strict one. A closed list is checked as
  `CHECK (status COLLATE utf8mb4_nopad_bin IN (…))`, since `utf8mb4_bin` ignores trailing spaces.
- `UNIQUE` and an exact search work on `_bin` columns, on values normalized first (`normalizeEmail()`), never through
  `CONVERT(… USING …)`, which keeps the index unused.

## Consequences

- `npm run migrate:verify` refuses any other collation and a table default other than `utf8mb4_bin`.
- The `text` filter of a list is case-sensitive on a `_bin` column.
