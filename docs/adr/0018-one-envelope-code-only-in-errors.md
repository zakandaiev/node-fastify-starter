# 18. One envelope, with code in errors only

## Status

Accepted

## Context

A frontend tells a success from an error, shows a translated text for each error and binds a validation error to its
field, whatever route or layer made the answer.

## Decision

- Every JSON answer is an envelope of `createEnvelope()`: `{ status: 'success', data }`, which a list extends with
  `pagination`, `sort` and `filters`, or `{ status: 'error', code, message }`, which a `422` extends with `validation`.
- `code` is in errors only, from the catalog `src/enums/error-code.js`. A general code ends with `_ERROR`; a state or a
  business conflict does not (`SESSION_REVOKED`, `CONTACT_TAKEN`).
- A route answers through `reply.ok()`, `reply.list()`, `reply.created()`, `reply.noContent()` or `reply.fail()`, never
  a `reply.send({ … })` of its own; a redirect, a stream, a file and a socket's frames (the envelope plus `type` and
  `id`) are the exceptions.

## Consequences

- A client reads `data` after any 2xx but `204`, and `code` after any error ([FRONTEND.md](../FRONTEND.md)). `401` and
  `403` mean authentication, authorization and the origin check only.
- A new business conflict is a code of the catalog without the suffix, named in `.response(409, { codes })`.
