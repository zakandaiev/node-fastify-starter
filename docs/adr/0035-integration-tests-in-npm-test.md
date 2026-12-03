# 35. Integration tests run in npm test

## Status

Accepted

## Context

Most of what can break lives between the code and its services: SQL on MariaDB, locks, Redis scripts, timeouts. A mock
of a database proves the mock.

## Decision

- `npm test` runs `tests/unit/` and `tests/integration/` together, on `node:test` and `fastify.inject()`; what can run
  locally is not mocked.
- An integration test runs on real MariaDB and Redis, with a database for each test file (`createTestDb()` of
  `tests/helper/db.js`) and a prefix of Redis keys of its own; nothing flushes Redis. The S3 tests run on MinIO, with
  a bucket for each file (`createTestBucket()` of `tests/helper/s3.js`).
- A test takes its config from `createTestConfig()` of `tests/helper/config.js`, never from a change of `process.env`.

## Consequences

- Without the services the integration tests are skipped with a message; with `CI` set, a skip is a failure.
- The CI runs MariaDB and Redis as service containers of the versions in `docker-compose.yml`, and MinIO by a step.
- A utility or a public function of the core comes with its test, a route with its happy path and its main refusal.
