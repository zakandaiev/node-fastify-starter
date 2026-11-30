# 9. Plain SQL migrations, expand and contract

## Status

Accepted

## Context

During a deploy two releases share one schema, and a migration that stops halfway leaves a database nobody can describe.

## Decision

- A migration is a pair of SQL files, `migrations/mariadb/<NNNN>_<name>.up.sql` and `.down.sql`, made by
  `npm run migrate:make -- --names=<name>`; seeds live in `migrations/mariadb/seed/`. The runner is part of the core.
- Never edit an applied file: its checksum in `_migrations` stops `npm run migrate:up`. A change is a new migration.
- Migrations expand and contract: they run before traffic moves, the previous release works on the new schema, and a
  rollback is the previous image tag.

## Consequences

- The API and the worker refuse to start while a migration of their build is missing or dirty. A dirty file stops later
  runs until someone settles it with one of the two statements its error prints.
- `npm run migrate:verify` compares the live schema with the one the files build; `npm run migrate:fresh` builds the
  database again, with `APP_MODE=dev` only.
