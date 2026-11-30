# 2. Native APIs before libraries

## Status

Accepted

## Context

Every package is code to audit, update and ship in the image, and Node.js 26 already has `fetch`, `node:crypto`,
`node:test`, `parseArgs`, `process.loadEnvFile()`, `structuredClone()` and `Intl`.

## Decision

- A package comes in only when Node has nothing for the job, or what it has falls short.
- Not used, with what takes their place: axios (`fetch` through `#core/http/index.js`), dotenv
  (`process.loadEnvFile()`), minimist (`parseArgs`), nodemon (`node --watch`), uuid (`uuidv7()`), moment and dayjs
  (`Date` in UTC and `Intl`), lodash (`src/utils/`), TypeBox, zod and joi (JSON Schema), ORMs and query builders (SQL),
  cron libraries (the scheduler of the worker), iovalkey (`ioredis`), body-parser (the parsers of Fastify).

## Consequences

- [GUIDE.md](../GUIDE.md#27-dependencies) gives each dependency its reason; a new runtime dependency adds its row there,
  with what Node lacks.
