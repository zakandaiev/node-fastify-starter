# 32. Swagger in dev mode only

## Status

Accepted

## Context

API docs on a production host give every visitor a map of every route, and Swagger UI runs scripts that the Content
Security Policy of the API forbids.

## Decision

- `plugins/200.swagger.js` registers `@fastify/swagger` and `@fastify/swagger-ui` only with `APP_MODE=dev`; in
  production `/docs` is the `404` of an unknown path.
- In dev mode the UI is at `/docs` and the OpenAPI 3.1 spec at `GET /docs/json`, built from the schemas of the routes
  and their `security`.
- The CSP of the API (`default-src 'none'`) is sent in production only.

## Consequences

- A frontend generates its client from `GET /docs/json` of a dev server, and the spec cannot drift from the code.
- The Authorize button of Swagger takes the `accessToken` that the dev sign-in gives.
- A shared server in dev mode shows Swagger, the details of errors and the dev sign-in: close it at the network level.
