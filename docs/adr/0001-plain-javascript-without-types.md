# 1. Plain JavaScript without types

## Status

Accepted

## Context

Any Node.js developer should be able to read and change the code, and Node should run the same files in development,
in tests, in scripts and in the image.

## Decision

- Plain JavaScript in ES modules: no TypeScript, no `.ts`, no `checkJs`, no JSDoc type annotations, no build step.
- `jsconfig.json` holds only `paths`, so that an editor resolves the `#…` aliases.
- Exact names, small functions, an early `TypeError` in a public function of the core, JSON Schema for requests and
  env, and tests do the work of types.

## Consequences

- `npm run dev` and the image run `src/` as it is.
- A wrong argument fails at the call, with a message that names the function and what it needs.
