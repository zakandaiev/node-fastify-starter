# 13. A context instead of a fastify singleton

## Status

Accepted

## Context

`createQuery()`, `withTransaction()`, `notify()` and `alert()` need the pool, the logger, the config and the current
transaction in the API, the worker, scripts and tests, and tests run apps of different configs side by side.

## Decision

- `buildApp({ config })` of `src/app.js` returns a Fastify instance without `listen`; nothing exports an instance.
- The dependencies ride in a context on `AsyncLocalStorage`: `createContext()`, `runInContext(context, fn)` and
  `getContext()` of `#core/context/index.js`. The API enters one for each request; a worker, a script or a test wraps
  its work in `runInContext()`.
- `buildApp()` opens no connection: the entrypoint checks MariaDB and the migrations before it listens or takes work.
  Only `src/config/env.js` reads `process.env`; the rest reads `config`.

## Consequences

- A unit test builds the app without MariaDB or Redis.
- What runs from an event of a socket (a callback of a body stream, `onRequestAbort`) is outside the context and logs
  through `request.log`.
