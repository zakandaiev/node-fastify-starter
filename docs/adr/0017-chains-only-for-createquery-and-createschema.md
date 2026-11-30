# 17. Chains only for createQuery and createSchema

## Status

Accepted

## Context

A chain reads well where its steps are optional, independent of their order and add to one result. Where steps are
required or ordered, a chain hides which ones and in what order.

## Decision

- Two chains and no more: `createQuery(sql, binding)` with `.filter()`, `.sort()`, `.paginate()` and `.cache()`, then
  `.execute()`; `createSchema(...sources)` with `.params()`, `.query()`, `.body()`, `.response()`,
  `.defaultResponses()` and `.meta()`, then `.build()`.
- A step comes once at most (`.response()` once for each status), in any order, and checks its input at once.
- Everything else is a plain call with an object of options, or a pure function: `notify({ to, type, payload })`,
  `alert({ title, dedupeKey, error })`, `buildPatch(input, { allowed })`.

## Consequences

- A new helper takes an object of options, not a builder.
