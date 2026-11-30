# 4. Native SQL without an ORM

## Status

Accepted

## Context

Lists need filters, sorting and pages, and reports need joins and aggregates. The SQL that runs must be the SQL a
developer reads, explains and tunes, and the code of lists must not be written again in every module.

## Decision

- A repository writes its SQL by hand. `createQuery(sql, binding)` runs it and adds what a list needs from the entity
  schema: filters, sorting, pages and the cache ([17](0017-chains-only-for-createquery-and-createschema.md)).
- Values are bound by name (`:id`, an array only in `IN (:ids)`), never concatenated; a column name comes from the
  schema or the code, never from the request.
- A write goes through `createQuery()` or the helpers `insertReturning`, `updateReturning`, `upsert` and
  `deleteByIds`, which take and give camelCase and keep the cache current ([12](0012-query-cache-on-table-versions.md)).
- `withTransaction(fn)` keeps the transaction in the context, so a repository takes no connection; a nested call is a
  savepoint, and Redis, HTTP and mail wait for `afterCommit()`.

## Consequences

- A new list is a SQL string, its entity schema and one chain ([RECIPES.md](../RECIPES.md#add-a-module)).
