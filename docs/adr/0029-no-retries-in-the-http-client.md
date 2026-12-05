# 29. No retries in the HTTP client

## Status

Accepted

## Context

A request of a user waits for every upstream it calls, and a call may have taken effect even when its answer was lost.

## Decision

- `fetchUpstream()` and `fetchJson()` of `#core/http/index.js` and `fetchExternal()` of `#core/http/external.js` make
  one attempt, under one deadline for the answer and its body (5 s, or 10 s for an address that came from outside) and
  a ceiling on the body (1 MiB, or 5 MiB); a call may set its own `timeout` and `maxBytes`.
- A failure is an `AppError` with the code `UPSTREAM_ERROR`, answered `502` with an alert when the route does not catch
  it. There is no circuit breaker.

## Consequences

- A slow upstream costs a request one deadline, never several.
- Work that must succeed in the end goes into a task (`enqueueTask()`) or a scheduled job, which try again, not into a
  loop around `fetch`.
- Two calls again are not retries of the client: `withAccessToken()` calls once more with a fresh token after a refusal
  of the one it had, and an SMS goes to the next provider within one attempt only when the one before surely did not
  send it.
- `fetchExternal()` also checks that every address DNS gives is public, at every redirect too.
