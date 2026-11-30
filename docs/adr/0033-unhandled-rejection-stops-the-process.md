# 33. An unhandled rejection stops the process

## Status

Accepted

## Context

A promise that rejects with nobody waiting for it, like an exception nobody caught, leaves the process in a state nobody
knows: a transaction half done, a connection in doubt, a request that never gets its answer.

## Decision

- `src/server.js` and `src/worker.js` call `handleFatalErrors()` of `#core/process/index.js` once: `uncaughtException`
  and `unhandledRejection` both log a `fatal` line, send the alert `Process failed` and shut down with the exit code 1.
- Past `config.app.fatalShutdownTimeout` (15 s) the process exits anyway; `config.app.closeTimeout` (5 s) must stay
  shorter, or the app refuses to build.

## Consequences

- The orchestrator restarts a broken process instead of leaving it to serve traffic, and a crash loop alerts once while
  the dedupe of the alert holds.
- The code leaves no promise unheld: work started side by side in `withTransaction(fn)` is awaited together, and in a
  callback of a stream, a timer or an emitter an error goes through `reply.send(error)`, not `reply.fail()`.
