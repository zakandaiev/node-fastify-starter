# 12. A query cache keyed by table versions

## Status

Accepted

## Context

A list with filters, sorting and pages gives many cache entries for one table, and the code that writes the table cannot
name them all. A write must still make every one of them stale, at once.

## Decision

- A read names its tables, `createQuery(sql).cache({ tables: [TABLE.USERS] })` or `wrapCache(key, fn, { tables })`,
  and the key of its entry holds the version of each table.
- A write moves the versions of its tables, and of those its foreign keys reach (`TABLE_DEPENDENTS`): `.cache()` on a
  write and the write helpers do it themselves; any other write calls `invalidateCacheTables()`.
- In a transaction a read skips the cache, and the move waits for `afterCommit()`. An entry lives 5 minutes unless the
  read names its `ttl`; `.cache()` refuses a table outside `TABLE`; a read with a `text` filter is not cached.

## Consequences

- No entry escapes a bump of its tables, and a stale entry takes memory until its TTL ends.
- A cache Redis with a `volatile-*` policy evicts entries, which have a TTL, and never versions, which have none.
