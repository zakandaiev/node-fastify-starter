# Guide

How the core works: its concepts, conventions and defaults with their reasons, and how to run it in production. The
[README](../README.md) runs the starter, [RECIPES](RECIPES.md) makes common changes step by step,
[FRONTEND](FRONTEND.md) is the client contract, and [SECURITY](SECURITY.md) the threat model.

## 1. Philosophy

1. **Native first**: a package is code to audit, update and ship, so one comes only when Node (`fetch`, `node:crypto`,
   `node:test`) has nothing as good ([§27]).
2. **One source of truth**: an entity schema feeds validation, Swagger, filters, sort and examples; a tunable value
   lives once, in `src/config/`.
3. **SQL by hand, no ORM**: the SQL that runs is the SQL you read, explain and tune; one chain, `createQuery()`, adds
   filters, sort, pages and cache.
4. **Composition**: a service is a flat module of functions.
5. **Fail fast**: a bad `.env`, a weak secret, a database that is unreachable, old or not migrated, a route without a
   response schema or `security` stop the start.
6. **Every outbound call has a timeout and an alert**; retries belong to the task or job.
7. **Redis speeds up; the database holds the truth**, since Redis may restart, evict keys or fail over to a replica
   that lags: without Redis the app runs on, slower, with rate limits and the dedupe of alerts per process.
8. **The core holds what production apps need**; the rest is an optional module ([§25]).
9. **What varies is a registry entry** (a sign-in provider, an alert or notification channel, a storage), so adding
   one changes no code that uses it; an entry is on when its settings exist, and the start log lists what is on.

## 2. Stack

Node.js 26 (`>=26.15.1`: a JSON body can crash an older one, CVE-2026-143945), ESM, no build step · Fastify 5 ·
MariaDB 12.3+ through `mysql2` (native `UUID`, `UUID_v7()`; MySQL and PostgreSQL are not supported) · Redis 8 through
`ioredis` · JSON Schema draft-07 in `.js` modules, AJV 8 · pino · ESLint 10 with `airbnb-base` · `node:test`.
Packages and reasons: [§27].

One database: the core leans on what MariaDB has (a native `UUID`, `INSERT … RETURNING`, `SKIP LOCKED`, a time limit
per statement, a collation that ignores case and accents), and a second dialect would double its SQL, migrations and
tests.

Not used: ORMs, query builders, `axios`, `lodash`, `moment`, `dayjs`, `uuid` (`uuidv7()`), `dotenv` (`initEnv()`),
`minimist`, `nodemon` (`node --watch`), `bcrypt` (no passwords), `body-parser`, TypeBox, zod, joi, cron libraries,
TypeScript, `checkJs`, JSDoc types. Node runs the files of `src/` as they are, and exact names, schemas, an early
`TypeError` and tests do the work of types; `jsconfig.json` holds `paths` only.

## 3. Folders and aliases

The tree is in the [README](../README.md).

- **Aliases** (`imports` of `package.json`; never `../`): `#config/`, `#core/`, `#enums/`, `#modules/`, `#schemas/`,
  `#utils/`; `#root/` in `scripts/` and `tests/` only. A new alias goes into `imports`, `paths` of `jsconfig.json` and
  `ALIAS_MAP` of `eslint.config.js`. Imports end in `.js`; built-ins use `node:`. A `./` import comes after the others:
  ESLint 10 crashes on that breach of `import/order` (`TypeError: sourceCode.getTokenOrCommentBefore is not a
  function`) instead of reporting it, and `lint:fix` cannot fix it.
- **Layers**, enforced by ESLint so the core never depends on a module: `utils` ← `core` ← `modules` ← `routes`,
  `plugins` with `routes`. `utils` imports only `utils`; `config` and `enums` import neither `core` nor `modules`;
  `schemas` sit between them and `core`.
- **Names**: files `kebab-case.js`, functions `camelCase`, constants `SCREAMING_SNAKE`, columns `snake_case`, API
  fields `camelCase`, booleans `is…`. Named exports; `export default` only for a Fastify plugin (a route file is one)
  and a notification template.
- **Errors**: `throw new AppError(ERROR_CODE.…)`; a public core function throws a `TypeError` on an argument it cannot
  use, before any statement. `async`/`await`, no `.then()`.
- **Values**: tunables in `src/config/`, a value an outside fact fixes as a named constant beside its code, closed
  lists in `src/enums/`, durations as strings with `s`, `m`, `h`, `d` or `w` (`'10m'`).
- **Env and logs**: `process.env` only in `src/config/env.js`. `console.log` only in `scripts/`; `request.log` in a
  request, `#core/logger` elsewhere, errors as `log.error({ err }, 'message')`.
- **Reuse**: search the exports of `src/utils/` and `src/core/` (`grep -rn "^export" src/utils src/core`) before writing
  a function; extend, never copy.
- **CPU-heavy work** runs off the event loop, in a bounded `worker_threads` pool of the module: a full queue answers
  `503`, a timeout `504` with a code the module adds (a 5xx without a catalog code, `503` aside, goes out as `500`).

## 4. Configuration

### 4.1 Env

Variables start with `APP_` and hold secrets and the description of the environment only, so a release behaves the
same on every deployment. No `*_ENABLE` switches: a feature is on when its settings exist, or by `APP_MODE`, and half
of its settings stops the start rather than turning it off unseen. `.env.example` lists all, with defaults safe for
production.

| Variable | Default | Meaning |
|---|---|---|
| `APP_MODE` | `prod` | `dev`: pretty logs, Swagger, error details, dev routes and sign-in ([§9.7]), `public/` at `/`, no CSP, `migrate:fresh` |
| `APP_PROTOCOL`, `APP_HOST` | `https`, required | the API's address: built URLs, `Secure` cookies, an allowed origin |
| `APP_SITE_HOST` | `APP_HOST` | the frontend on another host of the API's site (below) |
| `APP_CORS_ORIGINS` | | more origins, comma-separated |
| `APP_ADMIN_EMAILS` | | get the group `admin` at sign-in ([§9.6]) |
| `APP_HEALTH_PORT` | | the worker's health server |
| `APP_DATABASE_HOST`, `_PORT`, `_NAME`, `_USER`, `_PASSWORD` | required | MariaDB |
| `APP_DATABASE_CA` | | TLS to MariaDB ([§26]) |
| `APP_REDIS_HOST`, `_PORT`, `_USER`, `_PASSWORD` | host, port required | the main Redis ([§26]) |
| `APP_CACHE_REDIS_HOST`, `_PORT`, `_USER`, `_PASSWORD` | | a Redis of its own for the cache ([§6.5]) |
| `APP_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | | files in an S3 bucket instead of `upload/` ([§14]) |
| `APP_JWT_ACCESS_SECRET`, `APP_JWT_REFRESH_SECRET` | required | base64url, 32 characters at least (`npm run keygen`) |
| `APP_JWT_*_SECRET_PREVIOUS` | | the old key while rotating |
| `APP_OAUTH_<ID>_CLIENT_ID`, `_CLIENT_SECRET` | | a sign-in provider ([§9.6]) |
| `APP_OAUTH_APPLE_CLIENT_ID`, `_TEAM_ID`, `_KEY_ID`, `_PRIVATE_KEY` | | Sign in with Apple ([§9.11]): the Services ID, and the key that signs its client secret (`npm run keygen -- --apple=<.p8 file>`) |
| `APP_OAUTH_APPLE_BUNDLE_IDS` | | bundle ids of the apps that sign in by the sheet of Sign in with Apple, comma-separated ([§9.11]) |
| `APP_NATIVE_REDIRECT_URIS` | | deep links of native apps, comma-separated: turns on their sign-in ([§9.9]) |
| `APP_RECAPTCHA_SECRET` | | the legacy secret of a reCAPTCHA v3 key: turns on `security.captcha` ([§11]) |
| `APP_SMTP_HOST`, `_PORT`, `_FROM`, `_USER`, `_PASSWORD` | | the email channel ([§15]) |
| `APP_SMS_TWILIO_ACCOUNT_SID`, `_AUTH_TOKEN`, `_FROM` | | the SMS provider Twilio ([§15]) |
| `APP_SMS_KYIVSTAR_CLIENT_ID`, `_CLIENT_SECRET`, `_FROM`, `_API_URL` | | the SMS provider Kyivstar, Ukraine only; `_API_URL` (unset: production) names its sandbox or mock, `/sandbox/rest/v1` or `/mock/rest/v1` of its host |
| `APP_TELEGRAM_BOT_TOKEN`, `APP_TELEGRAM_BOT_USERNAME` | | the bot of the Telegram channel ([§15](#telegram)) and of the Mini App sign-in ([§9.8]) |
| `APP_PUSH_FCM_SERVICE_ACCOUNT` | | push to apps through FCM ([§15](#push)): the JSON key of a service account in base64url (`npm run keygen -- --fcm=<file>`) |
| `APP_PUSH_WEBPUSH_PRIVATE_KEY` | | push to browsers through Web Push ([§15](#push)): the VAPID private key (`npm run keygen -- --vapid`) |
| `APP_ALERT_TELEGRAM_BOT_TOKEN`, `_CHAT_ID`, `APP_ALERT_WEBHOOK_URL`, `APP_ALERT_SLACK_URL`, `APP_ALERT_DISCORD_URL` | | alert channels ([§16]) |
| `APP_LOG_API_KEY` | | lets a server post error reports ([§16]) |

- Importing `#config/env.js` sets `TZ=UTC`. `initEnv()` loads `.env` if present, takes `APP_NAME`, `APP_VERSION` and
  other metadata from `package.json`, lets the process env win (`''` is unset), validates, freezes and reports every
  error at once. No script uses `--env-file`.
- Set together: the cache Redis host and port; the SMTP host, port and `APP_SMTP_FROM`, and its user with its password
  (without them, no AUTH; port 465 is TLS at once, others require STARTTLS); the alert bot's token and chat id; the
  channel bot's token and username; a provider's id and secret; Apple's team, key id and key, which its client id and
  bundle ids need; an SMS provider's credentials and sender; all five `APP_S3_*`.
- `APP_SITE_HOST` (`app.example.com` beside `api.example.com`) takes the sign-in landings, the notification links and
  the host of the `@<host> #<code>` line of a phone code, joins the allowed origins and gives the markers a `Domain`
  ([§9.2]). A browser keeps the cookies of two sites apart: a host that shares no domain with `APP_HOST` (an IP
  address shares none) stops the start, and two hosts of a platform's domain, such as `*.vercel.app`, sign nobody in.

### 4.2 Config and tests

- `createConfig(env)` builds a frozen tree (`app`, `db`, `redis`, `auth`, `upload`, `worker`, `alert`, …); code reads
  `fastify.config` or the context's `config`. Only entrypoints, scripts and the test helper call `initEnv()`; tests use
  `createTestConfig()`, never `process.env`.
- `PAGINATION` (`defaultLimit` 20, `maxLimit` 100, `maxOffset` 10,000, `maxCursorLength` 2,048) and `SCHEMA_LIMITS`
  are static constants: schema modules read them at load.

### 4.3 CLI arguments

`readArgs()` (`src/config/arg.js`). Options go after `--` (`npm run dev -- --port=5000`), and a flag npm swallowed
(`npm run migrate:down --dry-run`) is an error. They win over env: `--port` and `--host` (the API listens on
`127.0.0.1:4173`, the image passes `--host=0.0.0.0`; the worker's health server takes them too); the migrator's
`--direction`, `--type`, `--names`, `--names-exclude`, `--dry-run` ([§6.7]); the job's `--name` ([§18]); the module
generator's `<module>`, an argument without a name that npm passes as it is, `--singular` and `--dry-run`, and keygen's
`--fcm`, `--vapid` and `--apple` ([§22]).

### 4.4 Paths

`absPath.*` and `resolvePath()` of `src/config/path.js` start at the project root; `workPath.upload` is `upload/` in
the working directory of the process.

## 5. The app: buildApp, the context, plugins, routes

### buildApp

`buildApp({ config })` (`src/app.js`) returns a Fastify instance that does not listen; there is no exported singleton.
It sets `trustProxy` ([§26]), a `uuidv7()` request id (`X-Request-Id`, `requestId` in logs), a 16 KB `bodyLimit` (a
route raises its own), a 2-minute `requestTimeout`, its own validator ([§7]) and error handler ([§8]). It opens no
connection: `server.js` and `worker.js` call `db.verify()` and `assertMigrated()` before work and connect Redis
without waiting (a script waits with `whenReady()`).

### The context

Core functions (`createQuery()`, `withTransaction()`, `notify()`, `alert()`) take their dependencies from an
`AsyncLocalStorage` context (`#core/context`), not from singletons: they run in the API, the worker, scripts and tests,
and tests run apps of different configs side by side.

- `createContext({ config, log, db, redis, cacheRedis, jwt, storage, realtime, requestId, transaction })` is frozen; a
  plugin that adds a service sets `fastify.context = createContext({ ...fastify.context, db })`.
- Each request runs in one; socket-event callbacks (body-parser streams, `onRequestAbort`, `onTimeout`) do not, so
  they log through `request.log`.
- Outside a request (worker, script, repository test), wrap the work in `runInContext(context, fn)`.

### Plugins

`src/plugins/NNN.<name>.js` load by number, in steps of 10 that leave room (`075.closing.js`). Each is a named `async`
function (a synchronous throw is an `uncaughtException`, not a failed start) exported as `fp(useDb, { name: 'db' })`
with a unique `name` (autoload silently merges duplicates). A plugin that brings a service decorates `fastify`, adds
the service to the context and closes it in `onClose`. A folder loads after every file; a name starting with `_` is
skipped. `000.error-handler.js` comes first, since a route keeps the error handler its scope had when it loaded.
`015.websocket.js` comes before any plugin that may refuse a request, or the socket of a refused upgrade outlives its
client and holds the close.

- **Hook returns**: `onError`, `onSend` and `preSerialization` return only a new payload, `preParsing` the stream it
  got, `onReady` and `preClose` nothing. Fastify takes any returned value for a body or an error: `return false` there
  is a bug.
- **Fatal errors**: `handleFatalErrors()` turns an uncaught exception or unhandled rejection into a `fatal` log, the
  alert `Process failed` and a graceful exit with code 1, forced after 15 s: the process is then in a state nobody
  knows (a transaction half done, a connection in doubt), and the orchestrator starts a clean one.
- **Closing**: from `preClose`, requests get `503` with `Retry-After` and `Connection: close`; open streams and sockets
  end at once ([§15](#live-updates)); running handlers get 5 s; then the database and Redis close.
- The worker loads no plugins: it builds its context from the same factories.

### Routes

Folder names are prefixes under `/api`: `src/routes/v1/users/` serves `/api/v1/users`. `controller.js`, `*.test.js`
and `_`-prefixed names are skipped; `routes/v1/dev/` loads in dev mode only. [FRONTEND](FRONTEND.md) describes the
routes of the core.

- A folder holds `index.js` (paths, `security`, limits) and `controller.js` (each handler with its schema right
  below: `patchUser`, `patchUserSchema`), which `index.js` imports as `import * as controller from './controller.js'`.
- **Every `/api` and `/health` route declares `security` ([§11]), each `:name` of its path in its params schema, and
  a response schema whose 2xx (but 204) types `data`, or the start fails.** Typed means `fast-json-stringify` can
  filter it at every depth: objects list `properties`, arrays type `items`, scalars name a `type`; `{}`,
  `additionalProperties: true`, an untyped `enum`, `$ref` and untyped `anyOf`/`oneOf`/`allOf` branches fail. File and
  stream answers are exempt: they declare `.response(200, { mediaType })`. A socket route declares none: each message
  has its own ([§15](#live-updates)).
- Versions are not inherited: `routes/v2/` holds only the endpoints that change, and the old one announces its sunset
  ([RECIPES](RECIPES.md#deprecate-a-route)).

## 6. The database

### 6.1 The driver

- A `mysql2/promise` pool in UTC: `DECIMAL` comes as a number, an unsafe `BIGINT` as a string, `TINYINT(1)` as a
  boolean (but `0` or `1` after `UNION`, an aggregate, `CASE` or `COALESCE`). `db.query()` works in a context only.
- **Text protocol only** (`query()`, never `execute()`): MariaDB drops the condition of a prepared `SELECT DISTINCT`
  with a numeric parameter.
- Placeholders are `:name`; an array expands only in `IN (:ids)`, where an empty one matches no row.
- `{ isTimeLimited: true }` caps a statement at 3 s; cached reads get it by themselves, public reads should ask.
- **Overload is `503` with `Retry-After`, never `500`**: a statement timeout, a full pool (10 connections, 50 queued),
  a server out of connections.
- `affectedRows` of an `UPDATE` counts matched rows. Errors become a `DbError` (no SQL, values masked) of `kind`
  `unique`, `deadlock`, `timeout` or `overload`; the last two are thrown as the `cause` of a
  `503 SERVICE_UNAVAILABLE_ERROR`, and `findDbError()` finds it in either form.
- Helpers take camelCase and bump their table's cache version: `upsert`, `insertReturning`, `updateReturning`,
  `deleteByIds`.

**Transactions**:

- `withTransaction(fn, { isolation, retry })` keeps its connection in the context, so repositories join without
  passing it; a nested call is a savepoint that runs as one statement of the `fn` around it: never await inside it
  work that `fn` started and has not finished, or both wait until the 30 s cap.
- **Inside `fn`, only statements of this database**, one at a time. Await side-by-side work together (`Promise.all`),
  never one by one: a rejection nobody holds kills the process. Redis, HTTP, mail and alerts go to `afterCommit(fn)`,
  which never runs after a rollback, runs at once outside a transaction and logs a failure without throwing it: work
  that must not be lost goes to a `notify()` or `enqueueTask()` row inside the transaction.
- After a lock conflict or a lost connection every later statement fails, even if `fn` caught the error.
- `retry: true` reruns once after a deadlock or a lock wait timeout. The cap is 30 s: past it nothing commits.
- Take locks in one order (`users`, then `sessions`) and read a row under its lock before writing it.

### 6.2 `createQuery`

```js
const query = await createQuery(LIST_SQL, binding)
  .cache({ tables: [TABLE.USERS], ttl: '5m' })
  .filter(userSchema, request.query)
  .sort(userSchema, request.query)
  .paginate(request.query)
  .execute();

return reply.list(query.getAll()); // { data, filters, sort, pagination }
```

- Readers: `fetch()`, `fetchAll()`, `fetchColumn(i)`, `affectedRows()`, `getAll()` (or `getFilters()`, `getSort()`,
  `getPagination()`). Rows come in camelCase, top level only.
- `userSchema` is an entity schema module (`import * as userSchema from '#schemas/entity/user.js'`); `tables` are
  values of `TABLE`.
- Steps are optional, in any order, once each. `.filter()`, `.sort()` and `.paginate()` need a `SELECT`, and
  `.filter()` and `.paginate()` refuse `FOR UPDATE`. With `.filter()`, a statement that needs a derived table
  ([§6.3]) is wrapped, so its `ORDER BY`, sort and filter columns name result columns only.
- Reserved binding names: `filter_*`, `pagination_limit`, `pagination_offset`, `pagination_cursor_*`. In a transaction
  a query skips the cache.
- `.paginate()` reads `limit` and `offset`, bounded by `PAGINATION`: the page numbers and total an admin panel shows,
  at the cost of the database reading every row an offset skips.
- **A feed pages by cursor**: `.paginate(payload, { isCursor: true })` reads `limit` and `cursor`, not `offset`, so a
  deep page skips no rows. It needs `.sort()` with an `isDefault` entry, and each `orderBy` of the entity lists bare
  columns of the result, `ASC` or `DESC` at most, each a field that is a string and never `null` (text or a moment),
  the last one unique; the statement goes into a derived table ([§6.3]). A text column compares as text (no `ENUM` or
  `SET`), and its `maxLength` or `enum` keeps its longest value, each character a six-character JSON escape, within
  `maxCursorLength`: about 210 characters beside an id, checked at load. `getPagination()` gives
  `{ total, limit, nextCursor, canLoadMore }`, the total counted on every page. A cursor of another order, or one that
  does not decode, is `422 VALIDATION_ERROR`; a page with a cursor skips the cache. The inbox pages so; its route takes
  `#schemas/common/cursor-pagination.js` ([§7]).
- Chains exist only in `createQuery()` and `createSchema()`, whose steps are optional and free of order; everything else
  is a plain call with an object of options.

### 6.3 The lexer and the operations on SQL

`#core/db/lexer.js` reads SQL as the server does, and `#core/db/sql.js` edits its top-level tokens. A filter wraps
the statement (`SELECT * FROM (<sql>) q WHERE …`) when it starts with `(` or `WITH`, has a top-level `UNION`,
`EXCEPT`, `INTERSECT`, `GROUP BY`, `HAVING`, `DISTINCT`, `WINDOW` or `OVER`, or has no `FROM`.

### 6.4 Filters and sort

`.filter(schema, payload, { options, disabled })` and `.sort(schema, payload)` read the entity's `filters` and `sort`:
one description builds the `WHERE` and `ORDER BY`, the `filters[]` and `sort[]` of the answer and the route's query
schema.

| Type | Value | Range (`operator: 'range'`) |
|---|---|---|
| `text` | `LIKE '%…%'`, escaped, case-sensitive on a `_bin` column; `isExact: true` gives `=` | |
| `boolean` | `=` | |
| `number`, `datetime` | `=` | `>= from`, `<= to` |
| `date` | the whole day | `>= from`, `< to + 1 day` |
| `options` | `=`; `isMultiple` takes `a,b` as `IN` | |

- The column is the key in snake_case, or `column: 'u.status'`; never from the request.
- Options come from the schema, the field's `enum` or the database (`{ options: { groupId: rows } }`). A value gone
  from a database list, and a filter marked `isDisabled`, are ignored, so old links keep working; a value outside a
  static list is `422`.
- A filter must also be in the route's `.query()`. An applied `text` filter turns the cache off.
- `sort` is a list of `{ value, label, orderBy, isDefault }`: `?sort=<value>` picks one, so column names never leak.
  End every `orderBy` with a unique column (`created_at DESC, id DESC`), or pages shuffle.

### 6.5 The cache: versions of tables

```js
createQuery(sql, binding).cache({ tables: [TABLE.USERS], ttl: '5m' }) // a SELECT reads through the cache
createQuery(updateSql, binding).cache({ tables: [TABLE.USERS] })      // a write invalidates
wrapCache(key, fn, { tables: [TABLE.USERS], ttl: '5m' })              // the same for any function
```

- A key hashes the query with the versions of its tables; a write runs `INCR table-version:<table>`, so dependent keys
  change and old entries expire (TTL 5 minutes by default). An invalidation cannot be forgotten or partial.
- **Every write bumps**: the helpers and `.cache({ tables })` do; any other write calls `invalidateCacheTables()`.
  Cascades follow `TABLE_DEPENDENTS`, checked against the migrations by a test.
- In a transaction reads skip the cache and bumps wait for the commit. `readCache`, `writeCache` and `deleteCache`
  keep plain keys, for data that may be stale until its TTL.
- `APP_CACHE_REDIS_*` moves the cache to a Redis of its own, the same in every process: cache entries may be evicted,
  sessions and limits may not ([§26]). With Redis down the cache is off, never an error.

Redis calls go through `runRedisSafely()`, which returns `REDIS_FAILURE` instead of throwing; the client has no
offline queue and a 1 s command timeout.

### 6.6 PATCH without overwriting

`buildPatch(body, { allowed })` puts the present keys into `SET`: `undefined` stays out, `null` writes `NULL`, nothing
to write is `409 NO_CHANGES`. A `PATCH` body (`.body(keys, { isPatch: true })`) has no `default` at any depth: it
would write what the client never sent.

### 6.7 Migrations

`scripts/migrate.js` applies `migrations/<version>_<name>.<up|down>.sql`, seeds from `migrations/seed/`.

- **Never edit an applied file**: its checksum stops the run. Add a migration.
- DDL commits by itself, so a file failing midway stays dirty and blocks every run until fixed by hand (the error
  prints the SQL for both outcomes). A file of DML alone, such as a seed, is atomic.
- `up` (all pending, one batch), `down` (the last batch, or `--names`), `status`, `make` (`-- --names=invoices`),
  `verify` (rebuilds the recorded files in a scratch database and compares the structure), `fresh` (dev mode only).
  `--dry-run` shows the plan; one migrator runs at a time; a signal cuts the running file (`KILL QUERY`) and runs no
  further file.
- `assertMigrated()` keeps the server and the worker down while a migration of their build is pending or dirty.
  Migrations run before traffic moves, hence expand and contract ([§26]).

### 6.8 Conventions of the schema

- `snake_case`, plural tables, foreign keys `<entity>_id` with an explicit `ON DELETE`, an English comment per table.
- **Primary key: a UUIDv7 in the native `UUID` type** (`DEFAULT UUID_v7()`); the app passes `uuidv7()`, since logs
  and related rows need the id before the insert.
- **Time: `DATETIME(3)` in UTC**, with `created_at` and `updated_at` on every table; an order by time ends with `id`.
- Money is `DECIMAL`; a closed list is a `VARCHAR` with a `CHECK`, not an `ENUM`, whose change rebuilds the table.
- **Name every index, foreign key and table `CHECK`** (`uq_invoices_user_number`, `fk_invoices_user`): `verify` fails
  on a name the server numbered; a column `CHECK` takes its column's name.
- Users are deleted for real, as a person who deletes an account expects their data gone: their rows cascade, and
  `audit_logs.actor_id` has no foreign key, so the record of who did what outlives them. Only a block keeps a person
  out.
- **Collations**: `utf8mb4` only, as columns of two charsets fail `=` with `Illegal mix of collations`. Tables default
  to `utf8mb4_bin`, the collation of machine strings and contacts (codes, statuses, emails), normalized in code, so a
  forgotten collation is the strict one; text for people (names, titles) names `utf8mb4_uca1400_ai_ci`. Uniqueness and
  exact search rely on `_bin` (under `ai_ci`, `josé@` finds `jose@`). `CHECK … IN` needs `COLLATE utf8mb4_nopad_bin`.

### 6.9 The tables of the core

`users`, `user_identities` (an account at a provider), `provider_tokens` (a refresh token to revoke, [§9.11]), `groups`,
`group_scopes` (codes of `src/enums/scope.js`), `user_groups`, `audit_logs`, `sessions`, `notifications`, `tasks`,
`job_runs`, `verification_codes`, `sign_in_codes` (the code of a native sign-in, [§9.9]), `api_keys` and
`api_key_scopes` ([§9.10]), `push_subscriptions` (the device of a session, [§15](#push)). The seed makes the system
group `admin`, with full access.

## 7. Schemas: one source of truth

JSON Schema draft-07 in `.js` modules, so limits and `enum`s are imported, never repeated. An entity schema
(`src/schemas/entity/*.js`, [RECIPES](RECIPES.md#add-a-module) builds one) exports `properties`, `filters`, `sort`,
`unique` (an index mapped to the field a duplicate is reported on) and `example`. A route's schema comes from
`createSchema()`:

```js
export const getUsersSchema = createSchema(userSchema, paginationSchema)
  .meta({ tags: ['Users'], summary: 'List the users' })
  .query(['status', 'sort', 'limit', 'offset'])
  .response(HTTP_STATUS.OK, { data: [...USER_LIST_FIELDS], format: 'array' })
  .defaultResponses()
  .build();
```

- **`.response()`: one list of keys gives the schema of `data` and its example**, and that schema filters what
  leaves: `fast-json-stringify` drops what it does not name. `codes` names the codes of an error status;
  `{ mediaType }` describes a text of its own type, a page or a stream, with no envelope.
- `.query()` unfolds filters (`<key>From`, `<key>To`, comma lists; up to 20 ids from the database) and `sort` into an
  `enum` of codes.
- A list read by a cursor takes `#schemas/common/cursor-pagination.js` for `pagination.js` and `'cursor'` for
  `'offset'`; `build()` fails when a column of a cursor is no field of the list's `data`, since a client reads a cursor
  in the clear, and when the query takes `'cursor'` without such a list.
- `.params(['id'])` validates the path ([§5](#routes)): an id that is no UUID is `404`.
- `.body(keys, { required, isPatch })`; `.defaultResponses()` adds 400, 401, 403, 404, 413, 415, 422, 429, 500 and
  503, and a route declares its own 200 and 409. A step given twice or an unknown field fails at load.
- Field factories (`#schemas/common/field.js`): `uuid` (lower case only, so an object has one address), `token`,
  `email`, `phone` (as typed, stored in E.164), `dateTimeUtc`, `isoDate`, `timeZone`, `url`, `text` (`minLength: 1`,
  so a field is cleared with `null`), `personName`, `enumOf`, `json` (free JSON, as a named field only), `nullable`,
  `pickFields`, `omitFields`.

**The validator**:

- A JSON body is not coerced: `null` stays `null`, a number is no string. Query, params, headers and forms are text,
  coerced.
- `removeAdditional` drops an unknown key of a closed object instead of refusing it. Formats of the app: `email`,
  `phone`, `date-time-utc` ([§19]), `person-name`, `time-zone`, `web-push-key` and `web-push-auth` ([§15](#push)).
- Every number gets a `finite` guard: with coercion `1e400` would pass a `maximum`.
- `pattern`, `format` and `uniqueItems` run only within `maxLength` or `maxItems`; without them in a request schema the
  start fails. A shared schema of `fastify.addSchema()` without them is left ungated, as is the regexp of a
  `patternProperties` key: give a shared schema its limits, keep a key regexp linear.

**Swagger** (dev mode only: in production it would map every route for any visitor, and its UI runs scripts the CSP
forbids): OpenAPI 3.1 at `/docs`, the spec at `/docs/json`, with each route's `security`.

## 8. The format of answers

```jsonc
{
  "status": "error",               // or "success"
  "code": "VALIDATION_ERROR",      // errors only: src/enums/error-code.js
  "message": "Validation error",   // English, for logs and developers
  "data": null,                    // always in a success; null without data
  "validation": [ { "column": "email", "columnValue": "abc", "operator": "format", "operatorValue": "email" } ],
  "meta": { "requestId": "…" }     // also the header X-Request-Id
}
```

A list adds `pagination`, `sort` and `filters` ([FRONTEND](FRONTEND.md#lists)); empty sections are left out. In dev
mode a 5xx but 503 carries `meta.stack`.

- **A success has no `code`.** General codes end in `_ERROR`; states and conflicts (`SESSION_REVOKED`,
  `NO_CHANGES`) do not. A frontend shows text by `code`, never `message`.
- **JSON goes out only through `reply.ok()`, `reply.list(query.getAll())`, `reply.created()`, `reply.noContent()` and
  `reply.fail()`**; redirects, streams, files and socket frames ([§15](#live-updates)) are the exceptions, and a replay
  of an idempotent request ([§11]) sends the envelope it keeps with the id of the retry. `ok`, `created` and `list`
  throw when the response schema lacks their status.
- **`reply.fail()` throws**: on the stack of a handler or hook only. In a stream, timer or emitter callback the throw
  kills the process; use `reply.send(error)` there.
- A route reached by browser navigation names its failure page in `config.failureLocation(code, request)`: an error
  becomes a `302` there.
- Errors are never cached.
- The catalog (`src/enums/error-code.js`): `BAD_REQUEST_ERROR` (a 4xx of Fastify or Node without a code, its status
  kept; a malformed `Idempotency-Key`), 400 `CAPTCHA_ERROR`, 401 `AUTHENTICATION_ERROR` and `SESSION_REVOKED`, 403
  `AUTHORIZATION_ERROR` and `ORIGIN_ERROR`, 404 `NOT_FOUND_ERROR` (also another user's object and an invalid path
  parameter), 409 `NO_CHANGES`, `CONTACT_TAKEN`, `IDENTITY_TAKEN`, `GROUP_PROTECTED`, `CODE_INVALID`, `CODE_EXPIRED`,
  `REQUEST_IN_PROGRESS`, `IDEMPOTENCY_KEY_REUSED`, `API_KEY_LIMIT` and `PUSH_KEY_MISMATCH`, 413
  `PAYLOAD_TOO_LARGE_ERROR`, 415 `UNSUPPORTED_MEDIA_TYPE_ERROR`, 422 `VALIDATION_ERROR`, 429 `RATE_LIMIT_ERROR`, 500
  `SERVER_ERROR`, 502 `UPSTREAM_ERROR`, 503 `SERVICE_UNAVAILABLE_ERROR` (pressure, overload, closing, a session that
  cannot be checked).
- **401 and 403 mean "signed out" or "blocked" to a frontend**, so only authentication, authorization and the Origin
  check give them; a plugin's 401 or 403 goes out as `400`. Infrastructure failures are 429 or 503, with
  `Retry-After`.
- `validation[]` holds at most 20 entries; `columnValue` is cut to 256 characters, `null` under a sensitive key. A
  duplicate is `operator: 'unique'` on the field the entity's `unique` maps.

## 9. Authentication

No passwords, as providers already guard people's credentials and, Telegram aside, confirm their email: a person signs
in through an OIDC provider ([§9.6]), a Telegram Mini App ([§9.8]), or the dev sign-in in dev mode ([§9.7]); a native
app goes through the same providers in the system browser ([§9.9]). A sign-in makes a session with two tokens. The
client side is in [FRONTEND](FRONTEND.md).

### 9.1 Tokens and their transport

- **Access**: a JWT (HS256) with `sub`, `sid` and `scopes`, 10 minutes, in the httpOnly cookie `accessToken` on
  `/api` or in `Authorization: Bearer` (curl, Swagger, tests, servers). Over 4000 bytes it fails its issue.
- **Refresh**: a JWT with a secret of its own, 30 days sliding and 90 at most, only in the httpOnly cookie
  `refreshToken` on `/api/v1/auth/refresh`, rotated at every use; the database keeps its SHA-256. A native app holds
  both in its own storage ([§9.9]); a service uses an API key ([§9.10]).
- Cookies keep tokens from XSS. `SameSite=Lax`, since a provider returns by a cross-site navigation; the Origin check
  covers the gap ([§11]). `Secure` follows `APP_PROTOCOL=https`. A route sets and clears cookies as its last step, so
  a 5xx never carries them. `request.cookies` is `null`, as the plugin runs without its hook: `readCookie()` of
  `#utils/header.js` reads one.
- Keys rotate through `APP_JWT_*_SECRET_PREVIOUS`, which only verifies ([SECURITY](SECURITY.md#secrets)).

### 9.2 Marker cookies

`hasSession` and `hasAccess` hold `'1'` while the refresh and the access token live, readable by the page: hints,
never the truth ([FRONTEND](FRONTEND.md#the-session)). `GET /api/v1/auth/me` gives the user's `id` and the token's
`scopes`.

With `APP_SITE_HOST` on another hostname, the markers take as `Domain` the closest domain both hosts are under
(`example.com` for `api.example.com` and `app.example.com`); the tokens stay host-only. Safari caps at 7 days a cookie
set by a fetch answer from a host whose IP address or CNAME differs from the page's
([WebKit](https://webkit.org/tracking-prevention/)). A refresh is such an answer: unless one proxy serves both hosts, a
Safari user idle for 7 days signs in again.

### 9.3 Revocation at once

A request is checked by its JWT, then process memory (2 s), then Redis, then the `sessions` row, the truth, so a
revocation takes hold at once without a read of the database on every request: revoked is `401 SESSION_REVOKED`, no
answer from Redis or the database is `503`, never 401. A revocation writes `revoked_at`, marks Redis and tells every
instance, which closes the session's streams and sockets at once. A change of groups reaches a person at their next
refresh (within 10 minutes), or at once by revoking their sessions.

### 9.4 Refresh: theft and races

`POST /api/v1/auth/refresh` takes no body; a native app rotates through `POST /api/v1/auth/token/refresh` by the same
rules ([§9.9]).

- **Rotation is atomic**: one `UPDATE … WHERE refresh_token_hash = :presented` must touch one row.
- **A replaced token used again is theft**: the session is revoked, with an alert and an audit record. A lost race (a
  current hash, no row touched) is a quiet `401 AUTHENTICATION_ERROR`.
- **No grace window**, since a replaced token that worked again would hide a thief's copy: a lost answer and a retry
  with the old cookie read as theft. A frontend refreshes under a Web Lock, and no proxy may repeat the request.
- A failure before the `UPDATE` is `503` (nothing rotated); a connection lost during it is `500`.

### 9.5 Sessions and devices

`GET /api/v1/sessions` lists them; `DELETE /api/v1/sessions/:id` ends one, `DELETE /api/v1/sessions` with
`?except=current` or `?scope=all` several, `POST /api/v1/auth/logout` this one. A user keeps at most 5 live sessions;
a new one ends the one idle longest. An open stream or socket is no activity: it ends with its session.

- **Lock order**: `users` rows first (actor and target in key order: `lockUsers()`, `lockActorAndUser()`), then
  `groups`, then the flow's own rows.
- **A transaction that makes or revokes sessions** runs with `SESSION_TRANSACTION` (`READ COMMITTED`, retried): under
  `REPEATABLE READ` a locking read fails with `ER_CHECKREAD` once another request rotated a session of the user.
- **The guard**: `security.auth: true` runs `authenticate` after the route's own `onRequest` hooks and the limiter;
  then `request.user` is `{ id, scopes }`, and the answer is `Cache-Control: no-store` unless the handler sets one.

### 9.6 OIDC

Any OIDC provider signs in through Authorization Code with PKCE (S256), or with the nonce for a record without it. A
provider is a record of `src/config/oauth.js`
(issuers, endpoints, `scope`, client authentication, claim names); Google, Telegram and Apple ship, and another is one
more record ([RECIPES](RECIPES.md#add-an-oidc-provider)).

- **A provider is on when `APP_OAUTH_<ID>_CLIENT_ID` and `_CLIENT_SECRET` are both set** (the id in upper case, `-`
  as `_`; Apple: the key of [§9.11] in place of the secret). It gets `GET /api/v1/auth/<id>` and its `redirect_uri`, `/api/v1/auth/<id>/callback`.
- The flow's `state`, PKCE verifier and target ride in httpOnly cookies for 10 minutes, binding it to its browser.
  Both routes only redirect: to the target, or with `authError=<code>`.
- The `id_token` comes over TLS from the token endpoint, so no JWKS: `iss`, `aud`, `azp` and `exp` are checked.
- Optional keys of a record: `isPkceSupported: false` sends `nonce` (the S256 of the verifier) in place of PKCE and
  requires it back in the `id_token`; `responseMode: 'form_post'` adds `POST …/callback`, which sends the browser on to
  the GET ([§9.11]); `clientSecretJwt` signs the client secret; `revocationUrl` keeps the refresh token of each sign-in
  and revokes it when the user is deleted.
- **Linking** (`?link=true`) requires the session that started the flow, so a planted cookie cannot link an attacker's
  account. **Merging** joins an existing account only by an email confirmed both by the provider and here (by a
  provider, a manager or a [code](#confirming-an-email-or-a-phone)), `CONTACT_TAKEN` otherwise; provider data fills only empty
  profile fields.
- **The first admin**: an email of `APP_ADMIN_EMAILS` that a provider confirmed gets the group `admin`.
- A new identity with an empty avatar queues the task `user.provider_picture`, which copies the provider's picture.
- Names are normalized, not validated (letters of any script, 1 to 40 code points); `toValidPersonName()` keeps the
  first word (`"Anna Maria"` gives `Anna`) or `NULL`.

### 9.7 Dev sign-in

`POST /api/v1/auth/login-dev` with `{ "email": "…" }`, in dev mode only, answers this machine only: a loopback
socket, a `Host` of `localhost`, `*.localhost`, a loopback address or `APP_HOST`, no forwarded client but loopback
hops. Anything else is a `404`, so the API in a container has none. An unknown email makes a confirmed user
(`APP_ADMIN_EMAILS` applies); the answer adds `accessToken` to `data`; the alert `Dev sign-in` goes out.

### 9.8 Telegram Mini App

`POST /api/v1/auth/telegram/mini-app` with `{ "initData": "…" }` signs in the Telegram user who opened a Mini App of
the bot ([FRONTEND](FRONTEND.md#telegram-mini-app)). It sets the session cookies and answers `{ id, scopes }` with
`Cache-Control: no-store`; a blocked user is `403`, an `initData` missing, empty or over 8,192 characters `422`. Its
limit is `routes.auth`, by the Telegram user and the address ([§12]).

- **On** while the bot of the Telegram channel is set ([§15](#telegram)) and `config.oauth.miniApp` is not `null`;
  off, the route is `404`. `GET /api/v1/auth/providers` never lists it; the start line `Sign-in is set up` carries
  `isMiniAppOn`.
- **`config.oauth.miniApp`**: `providerId` (`telegram`), the record whose identities it signs in to and the segment of
  its path; `maxAge` (`1h`), the oldest `auth_date` taken; `clockSkew` (`1m`), how far ahead of this clock one may be.
  The start checks it, and refuses a record whose claims read an email.
- **The check**: `hash` is the HMAC-SHA256 of the other fields under a key derived from the bot token, as Telegram
  signs them; `auth_date` within `maxAge`; `user` an object with a positive integer `id`. A refusal is
  `401 AUTHENTICATION_ERROR` without an alert, and its log line names the check in `err.cause.check`: `form`,
  `signature`, `auth-date` or `user`. `signature` on every sign-in means a Mini App of another bot: the Mini App must
  belong to the bot of `APP_TELEGRAM_BOT_TOKEN` (its main app or menu button in @BotFather).
- **One identity with the OIDC sign-in of Telegram**: the subject is the Telegram id, which the `telegram` record reads
  from its claim `id`. `initData` has no email, so a new person gets an account without one: no merge, no admin, the
  welcome in the inbox alone. The identity keeps the `user` of `initData` as its profile, and its `photo_url` fills an
  empty avatar as a provider's picture does.
- **No join by chat or Telegram id**: whoever signed up another way gets a second account at their first Mini App
  sign-in, unless that account linked Telegram first (`GET /api/v1/auth/telegram?link=true`, with
  `APP_OAUTH_TELEGRAM_*`). A Mini App sign-in links no chat for notifications: only the deep link does.
- **The bot token signs people in**: whoever holds it forges `initData` for any Telegram id and signs in as anyone with
  a `telegram` identity, admins included ([SECURITY](SECURITY.md#the-telegram-bot-token)). `miniApp: null` keeps the
  bot for notifications alone.

### 9.9 Native apps

An iOS or Android app signs in through the system browser and holds its tokens itself, while
`APP_NATIVE_REDIRECT_URIS` lists a deep link ([FRONTEND](FRONTEND.md#native-apps)):

```
GET  /api/v1/auth/<id>?codeChallenge=<S256>&redirectUri=<deep link>  (system browser)
     -> provider -> callback -> 302 <deep link>?code=<code>, or ?authError=<code>
POST /api/v1/auth/token          { code, codeVerifier } -> { id, scopes, accessToken, refreshToken,
                                                             accessExpiresIn, refreshExpiresIn }
POST /api/v1/auth/token/refresh  { refreshToken }       -> the same
```

- **A deep link** is an `https:` URL or a reverse-domain scheme (`com.example.app:/oauth`), written as `new URL()`
  writes it, without credentials, a query or a fragment; the app sends it character for character. An `https:` one
  on an origin of the site fails the start: the page's scripts would read the code.
- **The start** is the provider's own `GET /api/v1/auth/<id>` with `codeChallenge` (S256, 43 characters) and
  `redirectUri`, both or neither, never with `link` or `redirect`: an app links no other provider. Its failures go to
  the deep link with `authError`; a `redirectUri` not listed goes to the site's sign-in page.
- **The callback** signs the person in as for the web (merge, admin, welcome, picture), makes no session and no
  cookie, and answers with a one-time code of 1 minute (`config.oauth.native.codeTtl`) in the deep link. The table
  `sign_in_codes` keeps its SHA-256 and the challenge.
- **The exchange** checks the verifier against the challenge and makes the session for the app (its User-Agent and
  address). Unknown, expired, spent and a wrong verifier are one `401 AUTHENTICATION_ERROR`; a wrong verifier leaves
  the code live, and so does a client gone before the commit (`503`). A blocked user is `403`.
- **The refresh** rotates as `POST /api/v1/auth/refresh` does, theft included, from the body to the body, and touches
  no cookie. Both routes answer `Cache-Control: no-store`; the lifetimes are whole seconds from the answer.
- The routes count in `routes.auth`: the exchange by the address, the refresh by the user of the token and the address
  ([§12]). Without a deep link the exchange is `404`, and the refresh too unless an Apple app is listed ([§9.11]).

### 9.10 API keys

A service acts for a person by a key ([FRONTEND](FRONTEND.md#api-keys)):

```sh
curl -H "Authorization: Bearer nfs_7Qm…" https://<host>/api/v1/groups
```

- **A key** is `config.apiKey.prefix` (`nfs_`: set your project's own, so a secret scanner finds leaks) and 43 letters
  and digits. The database keeps its SHA-256; the key is in the answer of its creation alone. It rides only in
  `Authorization: Bearer`.
- **Where it works**: only on routes with `security.apiKey: true` ([§11]), which need `auth: true` and `scopes`; the
  routes of groups and users have it. Everywhere else, the account (`/me`), `/auth`, `/sessions`, streams, sockets and
  the key routes themselves, a key is the `401` of an unusable token: a key never makes keys or acts as the person.
- **Scopes**: action codes of the catalog only, no wildcard or `*`, fixed at creation. A request holds those of them the
  owner's groups grant now. It has `request.apiKey` (`{ id, scopes }`) and no session (`request.session` is `null`):
  a write judged by the database, as those of groups and users are ([§10]), passes
  `ceiling: request?.apiKey?.scopes ?? null` to `assertActorHolds()`, and `writeAudit()` takes the key from `request`.
- **Checks**: each process keeps a checked key and lets it in for 2 s (`config.auth.registryMemoryTtl`), then reads its
  row and the owner's scopes again. Deleting a key refuses it at once in that process and within 2 s in the others.
  `lastUsedAt` moves at most once an hour (`config.apiKey.touchInterval`).
- **Routes** (`auth: true`, never by a key): `GET /api/v1/api-keys`; `POST` with `{ name, scopes }` answers `201` with
  `key` once, limited by `routes.auth`; over `config.apiKey.maxPerUser` (10) `409 API_KEY_LIMIT`, a scope the owner
  lacks `403`; `DELETE /api/v1/api-keys/:id` `204`. A new key writes `api_key.create` and the notice
  `user.api_key_created` to every channel; audit records of a request by a key name it in `api_key_id`.
- Blocking the owner deletes their keys; deleting the owner deletes them too. Ending sessions leaves keys.

### 9.11 Sign in with Apple

The record `apple` signs in on the web like any provider, and an iOS app signs in either through the system browser
([§9.9]) or by its own sheet ([FRONTEND](FRONTEND.md#sign-in-with-apple-in-an-app)).

- **Settings**: `APP_OAUTH_APPLE_CLIENT_ID` is the Services ID of the site; `_TEAM_ID`, `_KEY_ID` and `_PRIVATE_KEY`
  (the `.p8` key, `npm run keygen -- --apple=<file>`) sign a client secret (ES256, 1 hour) for each call. The
  Services ID and every listed app must belong to the primary App ID of that key, or be grouped with it. Apple takes a
  return URL over https on a domain name: no `localhost`, no IP, so local work goes through a tunnel.
- **The web flow** asks for `name email` by `response_mode=form_post`, with a nonce in place of PKCE. Apple's page
  posts the code to `POST /api/v1/auth/apple/callback` (only the origin of `appleid.apple.com` passes), which answers
  `303` to the GET with `code`, `state` and `error`: there the `SameSite=Lax` cookies of the flow ride, the link
  included. The name Apple posts at the first consent alone waits in the cookie `oauthUser`, bound to the state.
- **The sheet of an app**: `POST /api/v1/auth/apple/native` with `{ bundleId, authorizationCode, firstName,
  lastName }`, while `APP_OAUTH_APPLE_BUNDLE_IDS` lists the app and the key is set. The code is exchanged as that app;
  the answer is the pair of [§9.9] for `POST /api/v1/auth/token/refresh`. Apple's user id is one for the site and the
  apps of a team, so all reach one identity; a bundle id not listed is `422`, a spent or expired code `401`.
- **Deletion revokes the grant**: each sign-in keeps the refresh token of its client in `provider_tokens`, and deleting
  the user queues the task `provider.token_revoke` for each, as the App Store asks. A refusal of the client, of the
  token's client or a missing key alerts at once; the task fails after its attempts, and its token goes with it.
- **Email**: an address `@privaterelay.appleid.com` or `@private.icloud.com` takes mail only from senders registered in
  Apple's "Sign in with Apple for Email Communication" (SPF or DKIM). The name never comes again, so a user without one
  sets it in the profile.

## 10. Authorization: groups and scopes

- **A scope** is `resource:action` (`users:read`, `users:manage`, `groups:read`, `groups:manage`); `<resource>:*`
  grants every action of its resource, later ones too, and `*` everything.
- **A group** is a set of scopes; `is_superadmin` gives `*`. Effective scopes, the union of a user's groups, ride in
  the access token from the sign-in or the last refresh, so a request checks them without reading the database.
- **The catalog is code**: `SCOPE_CATALOG` of `src/enums/scope.js`, served at `GET /api/v1/groups/scopes`. A code
  removed from it leaves `group_scopes` by a migration.
- **Ownership** is `/me` routes and `user_id` in the `WHERE`. **Another user's object answers 404, not 403.**
- Writes of groups and users judge their actor by the database, never by the token (`assertActorHolds()`); a request
  by an API key holds no more than the codes of the key ([§9.10]).

**Invariants**, each with a test:

- A group is changed only by a holder of `groups:manage` and of every scope the group grants, before and after: only a
  holder of `*` turns full access on or off.
- Nobody changes their own memberships, or themselves through the routes that manage users: they have `/me`.
- A user is changed, blocked or deleted only by an active holder of `users:manage` and of every scope the target
  holds; a future admin counts as holding `*`.
- The system group `admin` keeps its slug and full access, is never deleted, and keeps an active member, the way back
  in once the other groups with full access are gone (`409 GROUP_PROTECTED`).
- Users are blocked and deleted through the API, which revokes their sessions, never by SQL by hand.

Reading needs `<resource>:read` or `<resource>:manage`, writing `<resource>:manage`. An email a manager sets counts as
confirmed. Every write runs in `SESSION_TRANSACTION` with an audit record ([§20]).

## 11. Guards in one line

```js
fastify.patch('/:id', {
  schema: controller.patchUserSchema,
  security: {
    auth: true,                           // false: a public route, said out loud
    scopes: [SCOPE.USERS_MANAGE],         // ['a', 'b']: either; [['a', 'b']]: both
    rateLimit: { max: 20, window: '1m' }, // a counter of its own; false: none
  },
}, controller.patchUser);
```

- **`security` is required**, with `auth`, `scopes`, `rateLimit`, `captcha`, `idempotency`, `apiKey` and
  `crossSiteOrigins` only: a missing `security`, an unknown key, or a scope that is a wildcard, unknown or used without
  `auth: true` fails the start. `crossSiteOrigins` lists the origins of other sites whose pages may post to a route of
  `auth: false` that writes, such as Apple's form callback: https, or http on a loopback host.
- `rateLimit` is `false` or `{ max, window, ban, key }`; `max` may be a function of the request. `bodyKey` in place of
  `key` reads the key from the body: the limiter then counts in `preValidation`, once the body is parsed and before
  the schema, after the global hooks of that step and the route's own. A body the schema refuses is counted; one that
  does not parse (`400`), is too large (`413`) or of a type the route does not take (`415`) never is, nor what those
  hooks refuse. Such a route has `auth: false`, no `captcha` or `files`, only `POST`, `PUT`, `PATCH` or `DELETE`, and
  no `bodyLimit` above the app's, or the start fails.
- `captcha: CAPTCHA_ACTION.<NAME>` (`src/enums/captcha-action.js`) asks for a reCAPTCHA v3 token of that action in
  `X-Captcha-Token`, on a `POST`, `PUT`, `PATCH` or `DELETE` under a limit, while `APP_RECAPTCHA_SECRET` is set (a start
  line says whether). No token, one Google refuses, or one of another host or action is `400 CAPTCHA_ERROR`; Google
  unreachable, a wrong secret or an answer past the free quota is `502`; a score under `config.captcha.lowScore` (0.5)
  passes. Both refusals and low scores alert as `warning`.
- `idempotency: true` (with `auth: true`, on a write under a limit, without `files`) takes an optional
  `Idempotency-Key`: 1 to 255 printable ASCII characters without spaces, one per user action. The first run claims the
  key of its user; a retry with the same key and request (method, route, params, query, body) gets the first answer
  (its status and body: headers the handler set are not kept) for `config.idempotency.ttl` (1 h), a 2xx or a 4xx but
  401 and 429. A 5xx, a 3xx, an answer that is no envelope (a stream, a file) or is over `answerMaxBytes` (16 KiB), and
  one sent past `onSend` (`reply.hijack()`) free the key. A retry while the first runs is `409 REQUEST_IN_PROGRESS`
  with `Retry-After`, another request under the key `409 IDEMPOTENCY_KEY_REUSED`, a malformed key `400`. The records
  live in the main Redis, and each process keeps its own in memory too, for the time Redis is away. Not for an answer
  with a countdown or a one-time link.
- `websocket: true` makes a socket route ([§15](#live-updates)): a `GET` whose handler `defineSocket()` builds (no
  other route takes one), with `auth: true` and a `rateLimit` of its own (`config.rateLimit.routes.stream` fits),
  without a body or response schema or `wsHandler`. `scopes` and the schemas of params, query and headers are checked
  at the upgrade; Swagger leaves the route out.
- `apiKey: true` lets an API key in ([§9.10]): with `auth: true` and `scopes`, never with `captcha` or `websocket`. A
  route without it answers a key `401`, as an unusable token.
- `auth`, `scopes`, the idempotency key and `captcha` run in `onRequest` in that order, before the body is parsed or
  files stored; the key is claimed once the body is valid. A route outside the contract adds `fastify.guard.auth` and
  `fastify.guard.scope(…)` as hooks.

**The Origin check**: a `POST`, `PUT`, `PATCH` or `DELETE`, and a WebSocket upgrade, whose `Origin` (or else
`Referer`) is not in `config.cors.allowedOrigins` or the route's `security.crossSiteOrigins` is `403 ORIGIN_ERROR`. A
request with neither passes: CSRF needs a browser, and browsers send `Origin`. Nothing proves a request comes from your frontend
([SECURITY](SECURITY.md#what-is-not-protected)).

## 12. Rate limit

`@fastify/rate-limit` counts in Redis; **the key is the user, not the address**, since an office or a mobile NAT
shares one. `src/config/rate-limit.js` gives a guest 100 requests a minute by address (IPv6 by its /64) and a user 300
by id; past `max` + `ban` (30) in a window comes a ban. Presets for
`security.rateLimit`: `contactCode` and `contactCheck` (3 and 5 a minute: a code sent and typed, [§15]), `auth` (10 a
minute: every sign-in, refresh and code exchange, and a new API key), `publicRead` (600, no ban: a module's cached
public `GET`), `report` (20, or 100 with the key: `POST /api/v1/log/error`) and `stream` (30: an open of a stream or a
socket, [§15](#live-updates)).

- The user comes from a verified token, so a forged one cannot spend another's quota; a refresh, by cookie or body,
  counts by user and IP, the Mini App sign-in by the Telegram user of a verified `initData`, its id hashed, and IP (by
  IP alone otherwise).
- An API key counts by its id in the tier of a user once the process has checked it, by the address before: the
  database is never read ahead of the limiter ([§9.10]).
- One counter per request: `security.rateLimit` replaces the tier.
- A ban is `429` too (a 403 would read as signed out), with `Retry-After`.
- With Redis down each process counts in memory; a store failure lets the request through.
- **Internal requests are not limited**: a private socket address with no `X-Forwarded-For`, `Forwarded`,
  `X-Real-IP`, `CF-Connecting-IP` or `True-Client-IP`. An SSR server forwards its visitor's address.
- `/health/live`, `/upload/:key` and the webhooks of providers are outside the limiter (a provider never sends a
  refused report again; its signature is the gate); unknown paths and preflights meet none ([§26]).

## 13. HTTP in and out

**In**: `application/json` (Fastify's `text/plain` too, which a body schema refuses); a route with the `files` option
also takes `multipart/form-data` ([§14]), others answer a form `415`. A form belongs on a webhook route, which keeps the
raw text for the signature, and on the callback a provider posts to ([§9.11]): `useFormParser()` of
`#core/schema/form.js` adds the parser to their scopes alone, since a global one would let any site `POST` without a
preflight.

**Out**: every call goes through `#core/http`, with a deadline, a body cap, a log line and an alert.

- `fetchUpstream(url, { service, method, json, secrets })` resolves for any status and rejects with `UPSTREAM_ERROR`
  only when the way fails: a bad URL, the network, the deadline (5 s, body included), a body over 1 MB. `fetchJson()`
  also rejects a non-2xx or non-JSON answer.
- A redirect is an answer, never followed (`fetch()` would turn a `POST` into a `GET`).
- The log line has no body or headers and masks query values and the `secrets` you name.
- No retries or circuit breaker, as a user's request waits for every call and a call whose answer was lost may have
  taken effect: the task or job retries. An uncaught `UPSTREAM_ERROR` answers `502` and alerts. A provider's token is
  a cache of its own
  (`createAccessTokenCache()`, `withAccessToken()`: an answer that refuses the token, a `401` by default, gets a fresh
  one and one more call).

`fetchExternal()` fetches an address from outside (a provider's picture): every resolved address must be public and
the socket uses the checked one (no DNS rebinding); redirects are followed by hand, up to 3, on `allowedHosts` only;
the type must be in `allowedTypes`, the body at most 5 MB, all within 10 s by default; a `POST` (a push to a browser,
within the 20 s of a channel) sends a `Buffer` with its `Content-Length`, follows no redirect and reads the status
alone.

## 14. Files

A file comes in the body of the route that writes its row, as the two change together and a file no row names is
waste: no upload route, no table of files. The row keeps the storage key (`users.avatar_key`); the API gives the
address (`avatarUrl`).
[RECIPES](RECIPES.md#add-a-file-field-to-a-route) adds a field, [FRONTEND](FRONTEND.md#files) sends one.

- A route with the `files` option takes the same schema as JSON or `multipart/form-data`; in JSON a file field takes
  only `null` (removal). The handler reads `request.uploadedFiles`.
- **Limits** (`src/config/upload.js`): 10 MB a file and in total, 12 MB a form, 50 parts, 3 files at work per process
  (more is `503`). The 2-minute `requestTimeout` must carry 12 MB over a slow link: raise them together.
- Auth runs before the body. **The type comes from the bytes**, never the name; SVG and text are refused.
- **Images** (sharp): JPEG, PNG and WebP only, pixels capped, re-encoded upright, scaled and without metadata; the
  original never reaches the disk.
- A key is a UUIDv7 with the type's extension; the address is the only secret. On the disk, `GET /upload/:key` serves
  without auth or limiter, with a 365-day `immutable` cache.
- **Cleanup**: a request answered 400 or more removes its files. Run the service through `commitUploadedFiles()`:
  once it commits, the files belong to the row. Remove a file its row no longer names in `afterCommit()`.
- **One storage root, one database**: `storage.cleanup` removes files older than a day that no column of
  `STORAGE_KEY_COLUMNS` (`src/enums/table.js`) names. A column missing from that list loses its files. The root is
  `upload/`, or the bucket of `APP_S3_*`.
- **S3** (AWS, R2, MinIO, any store of the S3 API with conditional writes): the app signs its calls itself (SigV4, no
  SDK), path-style, 30 s each. The bucket stays private: `avatarUrl` is a signed `GET` of 7 days, signed at the start
  of a 3.5-day window, so it stays the same within the window and lives 3.5 days at least; there is no `/upload/`
  route. An object keeps its type, `Content-Disposition` and the 365-day cache; a put never writes over a key
  (`If-None-Match: *`). The app's key needs `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` on
  that bucket alone.

## 15. Notifications, the outbox and the worker

`notify()` writes one `notifications` row per channel inside the event's transaction, so a message outlives the death
of a process and never goes out for an event that rolled back:

```js
await notify({
  to: { userId },
  type: NOTIFICATION_TYPE.USER_WELCOME,
  payload: { firstName: 'John' },
  channels: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
  dedupKey: `${WELCOME_KEY_PREFIX}${userId}`,
});
```

- One table is the outbox, the inbox and the delivery state. `web` rows are written `sent` (the site's inbox,
  [FRONTEND](FRONTEND.md#notifications)); `email` rows `pending`, only when SMTP is set and the user has a confirmed
  email; `sms` rows only when an SMS provider is set and the user has a confirmed phone the app texts ([below](#sms-providers-and-failover));
  `telegram` rows only when the bot is set and the user has a linked chat that has not blocked it ([below](#telegram));
  `push` rows only when the user has a live device of a provider that is on ([below](#push)). A rollback leaves
  nothing; `dedupKey` makes a repeat a no-op while its rows live ([§18]).
- `notify()` locks the row of its user: an event that notifies another user locks that user with its other `users`
  rows first, in key order ([§9.5]).
- After the commit `outbox:wake` wakes the worker, which also polls every 15 s, and `realtime:wake` the user's
  streams ([below](#live-updates)).
- **Templates** (`src/core/notification/templates/`, one file per type): an `example` payload and a function per
  channel, `(payload, locale, { timeZone })`, in `en` and `uk`. Rows render at send (email, SMS, Telegram, push) or
  read (web), so a field an older payload lacks needs a neutral text. An SMS is `{ text }` of at most 70 characters, one
  segment in any language (`composeSms()` cuts the app name to fit); a Telegram message `{ text }` of the Bot API's
  HTML, at most 4,096 characters (`composeTelegram()`); a push `{ title, body, url }`, its JSON at most 2,048 bytes.
  Dev mode previews them at `GET /api/v1/dev/notifications/:type`; [RECIPES](RECIPES.md#add-a-notification-type) adds
  a type and [a language](RECIPES.md#add-a-language).
- Secrets go under `payload.secret`: web rows never keep it, other rows drop it when done.
- A template with `isAddressable` may go to an address of its own, `to: { userId, email }`, `{ userId, phone }` or
  `{ userId, telegramChatId }`, kept in `payload.secret`: a code to the address it confirms, a notice to the address or
  the chat a change left. Another type goes to the confirmed contact; `secret.recipient` is the key of `notify()` alone.
- A payload with `expiresAt` is cancelled (`expired`) rather than sent after that moment.
- A user mutes a channel by `isEmailMuted`, `isSmsMuted`, `isTelegramMuted` or `isPushMuted` of the profile;
  `GET /api/v1/notifications/channels` lists the channels that are on. Only a template with `isMutable` (the welcome)
  obeys: it is not written to a muted channel, and a row muted before its send is cancelled (`muted`). Security notices
  and codes always go; the security notices go by push too.
- **Tasks**: one-off worker jobs in `tasks`, the same mechanics: `enqueueTask()` in the event's transaction, run by a
  handler of `TASK_HANDLERS` or of a module's map, which joins it in `APP_TASK_HANDLERS` of `src/modules/handlers.js`
  ([RECIPES](RECIPES.md#add-a-background-task)); the worker does not start while a type has no handler.

### The worker

`src/worker.js` runs without Fastify: the outbox loop on `notifications` and `tasks`, and the scheduler ([§18]).

- It claims up to 10 rows with `FOR UPDATE SKIP LOCKED`, leases them for 10 minutes and sends each after the claim
  commits, on the database clock.
- It claims only the types it knows ([§26]).
- Retries back off `1m`, `5m`, `15m`, `1h`, `6h`, 6 attempts in all; the last failure alerts. An expired lease puts the
  row back. An email goes twice only when the process died and its lease ended.
- A recipient's permanent refusal cancels the row; a refusal of the app (credentials, TLS, sender) alerts at once and
  keeps retrying.
- A permanent refusal of the user's confirmed email sets `users.email_undeliverable_at` and writes `user.email_undeliverable`
  to the inbox once; mail still goes there, and a delivery or a confirmation by code clears the mark. A refusal of another
  address marks nothing.

### SMS providers and failover

The `sms` channel sends through providers (`src/core/notification/providers/`): `twilio` (any country its account
allows) and `kyivstar` (Ukraine; an OAuth token cached per process, a `401` fetches a fresh one once). Each is on when
its env is set ([RECIPES](RECIPES.md#add-an-sms-provider) adds one); `config.notification.sms` holds their order
(`failover`, Kyivstar first) and `callingCodes`, the countries the app pays to text (`380`).

- A number gets an SMS only in a listed country and when a provider that is on reaches it; checked at each send too.
- One attempt of a row tries the providers in order: a refusal of the recipient cancels the row; a refusal of the app
  (credentials, TLS, sender, region) alerts at once and goes on; a `429`, a `5xx` or a socket that never connected goes
  on, with a warning when the next one sends. A deadline or a cut connection stops the attempt with a warning: the
  message may have gone, so no second provider repeats it at once, and the row retries by its backoff.
- The row keeps `provider` and `provider_message_id`. Twilio posts delivery reports to `POST /api/v1/webhooks/twilio`
  (only with `APP_PROTOCOL=https`): signed by the auth token over the address, whose `?id=` names the row, and every
  parameter; another body is `415`, a form without the signature `401`. A report must name the provider and the message
  the row recorded, if any; the first final one sets `delivered_at` or `undelivered_at`, and a failure of the app
  (filtered text, suspended account) alerts. A row reported delivered before its retry is recorded sent, not sent again.

### Telegram

The `telegram` channel is on with `APP_TELEGRAM_BOT_TOKEN` and `APP_TELEGRAM_BOT_USERNAME`, a bot of @BotFather; the
same bot signs people in through its Mini App ([§9.8]) unless `config.oauth.miniApp` is `null`. While it does, its
token signs people in: give alerts a bot of their own, share the token with no other tool, and replace a leaked one
(`/revoke` in @BotFather, the new token in env, a restart, `npm run telegram:webhook`, and a new refresh key without
`*_PREVIOUS`, which ends the sessions it may have signed in). Messages go by `sendMessage` of
`src/core/telegram/bot-api.js`, which the alert channel shares, as HTML without a link preview.

- A user links a chat ([FRONTEND](FRONTEND.md#linking-telegram)): `POST /api/v1/users/me/telegram/link` makes a deep
  link `https://t.me/<bot>?start=<token>` for 10 minutes (`linkTtl`; the row keeps the token's SHA-256, and a new link
  ends the one before), and Start in it makes Telegram post `/start <token>` to `POST /api/v1/webhooks/telegram`. The
  link is judged at the moment of the message, so an update Telegram sends again still links; each use of a link moves
  `telegram_linked_at`.
- One chat, one account: a chat another account holds stays there; another chat of the user replaces theirs. A new
  chat writes `user.telegram_linked` to the inbox, a confirmed email and the chat, and `user.telegram_unlinked` to the
  chat it replaces. `DELETE /api/v1/users/me/telegram` (the bot off too), or `/stop` sent in the chat, unlinks it, with
  `user.telegram_unlinked` to the inbox, a confirmed email and the chat that leaves. A chat the bot is blocked in is
  told nothing; one that sends `/stop` always hears it.
- The bot replies in a private chat to a bare `/start` and to a `/start <token>` that links no new chat: a linked chat
  hears that its notices come there, another one that it needs a new link or that another account holds it. Other
  messages, groups and updates get nothing.
- A block of the bot sets `users.telegram_undeliverable_at` and writes `user.telegram_undeliverable` to the inbox once;
  nothing goes to the chat until the user unblocks the bot or sends `/start`, either of which clears the mark. A send
  refused for a block marks the same way.
- The webhook takes an update only with `X-Telegram-Bot-Api-Secret-Token`, an HMAC of the token checked before the body
  is read, and answers `204` whatever it holds; `npm run telegram:webhook` gives Telegram the address and the secret
  ([§26](#deploy-rules)). Without the bot, the link route, the webhook and the Mini App sign-in answer `404`.

### Push

The `push` channel sends to the devices of a user, with no SDK: apps through FCM (`APP_PUSH_FCM_SERVICE_ACCOUNT`),
browsers through Web Push (`APP_PUSH_WEBPUSH_PRIVATE_KEY`); the channel is on with either. A device registers with the
provider that gave it its token ([FRONTEND](FRONTEND.md#push)): `PUT /api/v1/notifications/push/fcm` or `/push/webpush`
(its `GET` gives the public key), `404` while that provider is off; `DELETE /api/v1/notifications/push` turns off the
device of the session, with its provider off too.

- **One device per session**: `push_subscriptions` keeps each device once, under the session that registered it last,
  as the app or the page does on every start. A push goes to the devices of live sessions alone;
  `push_subscription.cleanup` deletes the others ([§18]).
- **Fan-out**: the worker renders a row once and sends to every device at once; one that takes it makes the row
  `sent`. A device that is gone (FCM `UNREGISTERED`, a Web Push `404` or `410`) or subscribed for an old key is deleted
  with a log line alone; one refused for good otherwise (a token of another project, a refused VAPID token, an endpoint
  its push service refuses) is deleted with a warning. A refusal of the app (credentials, TLS, a push too large)
  alerts at once and keeps the device; a device that failed for now beside one that took the push misses it, with a
  warning. When none took it, the row is cancelled if each refused for good, and retried otherwise.
- **The end of a push** is the `created_at` of its row plus `config.notification.push.ttl` (`1d`), or
  `payload.expiresAt` when sooner: a row past it is cancelled (`expired`), and a provider keeps a push for a device
  that is off until then. The row's id tags the push, so a retry replaces the one a device shows.
- **FCM**: the service account trades an RS256 assertion it signs for an access token (the JWT-bearer grant), cached
  per process; a `401` fetches a fresh one once, unless a code of FCM names the APNs or web push key of the project.
  A message carries `title`, `body` and `data` (`type`, `url`), with the end and the tag of the push for Android, APNs
  and the web.
- **Web Push** (RFC 8030, 8291, 8292): a push is encrypted to the keys of the browser (`aes128gcm`) and signed by an
  ES256 VAPID token of 12 hours per push service, whose `sub` is the app's address when https and not loopback, else
  `mailto:` and the first of `APP_ADMIN_EMAILS`. An endpoint is https on a push service of
  `config.notification.push.providers.webpush.allowedHosts` (Chrome, Firefox, Safari, Edge), without a port, checked at
  its `PUT` (`422`) and at each send; a redirect is never followed. A `401` or `403` deletes the device, unless its
  token was over an hour old: the token is then signed again for one more call. A subscription keeps the hash of the
  key it was made for, and a `PUT` for another key is `409 PUSH_KEY_MISMATCH`; an endpoint another session holds moves
  only with the `auth` secret it was made with, else `409 CONTACT_TAKEN`.

### Confirming an email or a phone

While the email channel is on, `src/core/verification` confirms a user's address by a code
([FRONTEND](FRONTEND.md#confirming-a-contact)): `POST` and `GET /api/v1/users/me/email/code`, `PUT /api/v1/users/me/email`;
while an SMS provider is on, a phone the same way under `/api/v1/users/me/phone`, and `DELETE /api/v1/users/me/phone`
removes it at any time, the provider off too. A phone is stored in E.164, confirmed or not at all; two accounts may
hold one number, and it signs nobody in.

- A code is 6 digits for 10 minutes; `verification_codes` keeps `sha256("<user id>:<address>:<code>")`, never the
  code, so it confirms that address for that user only. A new code ends the one before it and cancels its message:
  one a worker is already sending goes, but is not retried.
- The database holds the limits, so a Redis outage lifts none: 3 wrong codes use a code up, a new one waits a minute
  after the live one, a user gets 10 a day and a mailbox (its `+tag` cut) or a number 20 a day from other users,
  deleted ones too, and all users together 1,000 SMS codes a day (`typeDailyLimits`, an alert when reached). The route
  limits, by user, only stop floods.
- `confirmVerificationCode()` runs its own transaction: a wrong code is counted by a commit before the `409`.
- An email another account holds gets its code too, so the answer tells nobody who has signed up; its `PUT` is a
  `422`. An address of `APP_ADMIN_EMAILS` needs a provider identity of the user that confirms it (`409 CONTACT_TAKEN`).
- A changed email writes `user.email_changed` to the inbox and the linked Telegram chat, and to the old address while
  it was confirmed and took mail: a confirmed email lets a provider sign-in with that address into the account.
- `verification_codes` is written by its primary key only (the cleanup locks by another index); `verification_code.cleanup`
  deletes codes older than a day.

### Live updates

`GET /api/v1/notifications/stream` is a stream of server-sent events of the inbox
([FRONTEND](FRONTEND.md#live-updates)): each new notification is an event whose `id` is the notification's id and
whose data is the item of the list.

- **The bus is a doorbell**: after the commit of a `web` row, `notify()` publishes the user's id on `realtime:wake`, in
  the API and the worker. Each stream then reads its own feed from the database (`src/core/realtime`), so nothing
  personal rides on Redis, and a lost wake delays a row but never loses it.
- **A cursor with an overlap**: a stream reads rows from the `created_at` of the last one it sent, minus
  `db.transactionTimeout` + `worker.clockSkew` (35 s), and skips the ids it sent: ids and moments are not the order of
  commits. A reconnect may repeat a notification; the page drops it by id.
- **The open reads before the head**, so a database failure is an error envelope, not a `200` that ends. A browser's
  `Last-Event-ID` replays what came after it; without one, the stream starts now and its first block carries the
  newest id. An id that is not the user's, too old, or a gap above 100 rows or 256 KiB is `reset`: read the list again.
- **The session bounds a stream**, not the access token: it is checked before every read, and a revocation closes the
  stream with `close` (`SESSION_REVOKED`) at once.
- **Every 30 s a catch-up** reads the rows the streams of the process lack, for wakes that came late or never (Redis
  down, a publisher that died after its commit); a publish Redis refuses still wakes the streams of its own process.
- Per process: 10 streams a user (`429`), 5,000 in all (`503`), the reads on 2 connections of the pool, a comment
  every 25 s, a client that does not read cut past 256 KiB. A close ends each stream with its own `retry` of 3–13 s.
- **A feed of a module** is a route with the options of `GET /api/v1/notifications/stream`: its handler returns
  `openEventStream()` with a feed shaped as `notificationFeed`, and the writes of the module call `wakeStreams(userId)`
  in `afterCommit()`.

**WebSocket**: a module adds a route of messages both ways with `defineSocket()` of `src/core/realtime/socket.js`
([RECIPES](RECIPES.md#add-a-websocket-route)); the core has none. An event a page must not miss goes through a feed
over SSE instead.

- **Declared**: a `GET` with `websocket: true` ([§11]) whose handler is
  `defineSocket({ messages, events, onOpen, onClose })`. A message type maps to `{ schema, handler }`: the `body` of a
  `createSchema()` result checks its `data` (without a `body` the handler gets `undefined`), its `200` cuts the answer.
  An event type maps to a schema whose `200` cuts each push. `handler(socket, data)` runs in the context of the
  upgrade, outside any transaction; `socket` is `{ user: { id }, params, query, send }`.
- **Frames** are text JSON. In: `{ type, id, data }`, other keys ignored; `id` is 1 to 36 printable ASCII characters
  without spaces. An answer is `{ type, id, status, data }`, the envelope of [§8] without `meta`; a push has no `id`. A
  message with `id` gets exactly one answer, what its handler returns or an error; one without is answered only when it
  fails. The messages of a socket run one at a time, in order; pushes go out between them. Those the page sent before
  its close still run, unanswered, and `onClose` runs once after them; once the server closes or cuts the socket, those
  still waiting are dropped.
- **A failure is an error frame**, and the socket stays: `type: "error"` with the `id` and the body an HTTP error would
  have (`validation[]` for invalid `data`, `NOT_FOUND_ERROR` for an unknown type, `meta.requestId` of the upgrade),
  logged and alerted as the failure of a request. A throw of `onOpen` closes the socket, the code as its reason: `4401`
  for a 401, `1011` for a 5xx, `1008` for the rest.
- **Limits**: past 16 KiB a message the socket closes with `1009`; past 60 messages in 10 s or 60 in progress, `1008`
  (`RATE_LIMIT_ERROR`); on binary, `1003`; on a malformed frame (no JSON object, no string `type`, a bad `id`, a
  `__proto__` or `constructor.prototype` key at any depth), `1008` (`BAD_REQUEST_ERROR`). A client that reads nothing
  is cut past 256 KiB, one that missed the pong of a beat (25 s) at the next. Sockets count in the caps of streams. A
  refused handshake gets an HTTP answer before the `101`: `403` (Origin), `401` (auth, a known revoked session), `429`
  (the limiter, the cap of a user), `503` (the cap of the process, pressure, the close), `400` (a subprotocol). A close
  sends `1001` and cuts what is still open 1 s later.
- **The session** is checked before each message and at the beat after a push: a revoked one closes the socket with
  `4401` (`SESSION_REVOKED`), and a revocation does so at once. With Redis and the database both away a message gets an
  error frame `503`, and the socket stays. The scopes are those of the upgrade for the life of the socket, so a handler
  judges rights by the database.
- **Pushes**: `socket.send(type, data)` from a handler, or from module state that `onOpen` fills and `onClose` empties;
  it returns `false` once the socket is closing, and throws for a type `events` lacks or data its `200` cannot
  serialize: in a timer or emitter callback, catch it, or the throw kills the process. It reaches the sockets of its
  process: another process needs a doorbell of the module, as `realtime:wake` is for the streams.

## 16. Alerts

`alert()` tells the administrators of a failure; any process calls it, in a context.

```js
await alert({ title: 'Payment provider failed', dedupeKey: `payments:${reason}`, error });
```

- It never throws. `isDetached: true` returns once dedupe and throttle decided, for callers that must not wait.
- A message carries the app, the path, the cleaned error and, given `request`, its method, ip, user and id; never
  headers, bodies or queries.
- **Dedupe**: one alert per `dedupeKey` an hour; the key names the place and the cause, never an id or a time.
- **Throttle**: one message a minute per space (`internal`, `public` for page reports) and class (`failure`,
  `warning`, `silent`); the rest are counted into the next. `warning` is what anyone can cause (limits, pressure,
  overload), so it never mutes a `failure`: such an alert passes `throttleClass: THROTTLE_CLASS.WARNING`.
- State lives in Redis, in process memory while Redis is down. No quiet hours, as an alert held till morning is a
  failure nobody fixes at night: whoever wants a quiet night mutes the chat.
- Channels, each on when its settings exist ([RECIPES](RECIPES.md#add-an-alert-channel)): `telegram`, `webhook`
  (JSON), `slack`, `discord`. A failed delivery logs `Alert not delivered` with a reason, never the text or a token.

The core alerts on a 5xx (not 503), a failed upstream, database trouble, a fatal error, an outage over a minute of the
Redis that holds the cache, limits and bans, pressure, a refresh replay, a dev sign-in, a failed migration or job,
outbox trouble, refusals of mail, SMS, Telegram and push providers, a failover, a push device refused for good or
missed, a provider's report of a failure of the app, a webhook without a valid signature, the daily cap of SMS codes,
captcha refusals and low scores, and frontend reports. With a cache Redis of its own, an outage of the main one sends
no alert: `/health/redis` and the log show it.

**Frontend errors**: `POST /api/v1/log/error` takes page reports from an allowed `Origin`, or, with no `Origin`, with
`Authorization: Bearer <APP_LOG_API_KEY>`. The answer is always `200` and never waits for the channels, so a page
cannot learn whether they work.

**Canary**: `alert.canary` sends a silent alert every Monday 09:00 UTC once a channel is on; a week without it means
alerts do not arrive. `npm run alert:test` sends a real one to each channel and prints a verdict.

## 17. Health and observability

```text
GET /health/live      the process is alive; asks no service; outside the limiter and the pressure guard
GET /health/ready     every check: 503 when a critical one fails
GET /health/<check>   one check: mariadb, redis, migration, cache-redis (with APP_CACHE_REDIS_*), the worker's scheduler
```

- **Critical**: `mariadb` and `migration` (every migration of this build applied). A failure is `unhealthy`, `503`.
- **Not critical**: `redis`, `cache-redis`, `scheduler` give `degraded` and `200`, since a `503` would drop every
  instance from the balancer at once. Asked alone, any check that fails is `503`.
- A check has 2 s; the reason of a failure goes only to the log, as it may name a service's address. The Redis checks
  warn when the eviction policy does not fit ([§26]).
- The worker's health server listens on `APP_HEALTH_PORT` or `--port`, at `127.0.0.1` unless `--host`.

**Logs**: pino JSON at `info` (pretty in dev mode); every request line carries `requestId`.

- `log.error({ err }, 'message')` flattens the `cause` chain, drops SQL and masks quoted values.
- Sensitive-looking keys are masked in logged objects, not in child-logger bindings: put only ids there. URLs lose
  their query and fragment.
- SQL logs at `info` with placeholders and duration (`warn` past 1 s); values only at `debug`, since they are
  personal data.

**The pressure guard** answers `503` while the event loop lags (a mean delay over 1 s, or a utilization over 0.8 for
10 s); `/health/live` and preflights still pass.

## 18. The scheduler and cleanups

The scheduler lives in the worker only; `npm run job -- --name=<job>` runs a job once by the same path.

- **No cron**: `{ every: '15m', offset: '7m' }` or `{ dailyAt: '03:10' }`, in UTC.
- `src/config/schedule.js` holds each job's schedule, `timeout` and settings, `JOB_HANDLERS` its code, joined with a
  module's records in `APP_JOB_HANDLERS` of `src/modules/handlers.js` ([RECIPES](RECIPES.md#add-a-scheduled-job)); a
  job without settings is off, named with its reason at start.
- **Each slot runs once**, however many workers run: a tick on the database clock claims it by an `INSERT` into
  `job_runs`, unique on `(job, slot)`.
- A slot that comes while its job runs is `skipped`; a run past its `timeout` plus a minute is abandoned, with an
  alert. A missed slot runs at the next start, the last one only.
- A batch job runs at most `maxBatches` × `batchSize` rows within its `timeout`; the rest waits for the next slot.

| Job | UTC | Does |
|---|---|---|
| `outbox.stuck_check` | every 5 minutes | alerts on a due outbox row older than 15 minutes |
| `session.cleanup` | 03:10 | deletes sessions expired over 30 days ago |
| `notification.cleanup` | 03:20 | deletes notifications 90 days after their final status |
| `task.cleanup` | 03:30 | deletes tasks 30 days after their final status |
| `storage.cleanup` | 03:40 | removes unreferenced files older than a day ([§14]) |
| `job_run.cleanup` | 03:50 | deletes `job_runs` older than 30 days |
| `verification_code.cleanup` | 04:00 | deletes one-time codes sent over a day ago |
| `sign_in_code.cleanup` | 04:10 | deletes the codes of native sign-ins expired over a day ago ([§9.9]) |
| `push_subscription.cleanup` | every hour | deletes the push devices of sessions revoked or expired ([§15](#push)) |
| `alert.canary` | Mondays 09:00 | a silent alert through the whole path ([§16]) |

A cleanup deletes in batches with `FOR UPDATE SKIP LOCKED`, so it never waits on a busy row
([RECIPES](RECIPES.md#add-a-scheduled-job)); `push_subscription.cleanup` reads its batch without a lock, as a session
that has ended never lives again.

## 19. Time in UTC

- The process runs with `TZ=UTC`, every database session at `+00:00`.
- A moment comes in as ISO 8601 with `Z` or `+00:00` (no zone is `422`), goes out as `YYYY-MM-DDTHH:mm:ss.sssZ` and is
  stored as `DATETIME(3)`.
- A time several processes share (a lease, a backoff, a slot) comes from the database clock, `CURRENT_TIMESTAMP(3)` in
  SQL or `now()` of `#core/db/index.js`, since the clocks of hosts and containers differ.
- A user's time zone (`users.timezone`) only shapes notification texts.
- Code uses `Date` in UTC and `Intl` through `#utils/date.js`; never `new Date(string)` without a zone.

## 20. More on security

[SECURITY](SECURITY.md) covers what is protected and what is not. Beyond sign-in, guards and limits:

- **Headers**: in prod a CSP that allows nothing (`default-src 'none'`; none in dev mode, for Swagger UI),
  `X-Frame-Options: DENY`, and helmet's defaults.
- **CORS** echoes only `config.cors.allowedOrigins`, with credentials.
- **Compression** applies to answers only, never to `text/event-stream` or WebSocket frames; request bodies are never
  decompressed.
- Secrets compare with `timingSafeEqual()`.
- **Audit**: `writeAudit()` writes an `audit_logs` row inside `withTransaction()` only, so it commits with the action.
  `action` is a constant of `src/enums/audit-action.js`; `meta` is masked. Only real changes are audited, never
  refusals a guest can cause.

## 21. Utilities

`src/utils/` holds pure functions with tests that import only other utilities; a helper two modules could use goes
here.

## 22. npm scripts and tests

The [README](../README.md) lists the scripts.

- `migrate:down` and `migrate:fresh` destroy tables; `alert:test` sends for real; `telegram:webhook` moves the bot's
  updates to this app, so a dev machine needs a bot of its own.
- `npm run job` exits `0` when the run is done and `1` when it failed, was refused or was stopped.
- `keygen` prints a random secret; with `-- --fcm=<file>`, the line of `APP_PUSH_FCM_SERVICE_ACCOUNT` for the JSON key
  of a service account; with `-- --vapid`, that of a new `APP_PUSH_WEBPUSH_PRIVATE_KEY`, then its public key; with
  `-- --apple=<.p8 file>`, that of `APP_OAUTH_APPLE_PRIVATE_KEY`, and of `_KEY_ID` when the file is `AuthKey_<id>.p8`.
- `job` and `migrate` stop gracefully on the first `SIGINT` or `SIGTERM`. On Linux and macOS `npm run` echoes the
  terminal's `SIGINT`, so a second signal within 0.5 s is ignored; a later one ends the process at once.
- `make:module <name>` (`scripts/make-module.js`, templates in `scripts/templates/module/`) writes a module of rows each
  user owns as [RECIPES](RECIPES.md#add-a-module) describes it, and puts its table into `TABLE` and `TABLE_DEPENDENTS`,
  each before a fixed anchor. It plans everything first and writes nothing when a list changed its shape or holds the
  table already, when the table is a word MariaDB reserves (`SQL_RESERVED_WORDS`) or when a file it would write does not
  parse. Its test generates a module in a copy of the project and runs lint, its tests and the tests of the starter that
  read what a new table joins: a template that falls behind a convention, or such a test that a new table breaks, fails
  `npm test`.

**Tests**: `node:test` and `fastify.inject()`; no mocks of what runs locally, as most breakage lives between the code
and its services, and a mock of a database proves the mock. Each utility and public core function has a test; a
route, its happy path and main refusal.

- `tests/unit/` needs no service. `tests/integration/` runs on real MariaDB and Redis: each file gets its own database
  (`createTestDb()`) and Redis key prefix; nothing runs `FLUSH`. The S3 tests take MinIO on `127.0.0.1:9000`
  (`docker compose up --wait minio`) and a bucket per file (`createTestBucket()`); no test reads `APP_S3_*`.
- `tests/helper/session.js` signs in for real to test a protected route.
- A test of a list a project extends (an enum, a registry, the templates) pins only the entries of the core and holds
  every entry to its rule; a closed list only the core owns, such as `NOTIFICATION_CHANNEL`, stays whole: what a project
  adds fails a test of the starter only by breaking a rule.
- Without the services integration tests are skipped with a message; with `CI` set a skip fails the run.

## 23. Docker and deploy

**`Dockerfile`**: two stages on `node:26-alpine`, `npm ci --omit=dev --ignore-scripts`, `NODE_ENV=production`,
`TZ=UTC`, `USER node`, port 4173, `node src/server.js --host=0.0.0.0`. `upload/` is owned by `node`, so a named volume
there is writable. `.dockerignore` is an allow-list: `.env*`, keys, `docs/` and `tests/` never reach the image. No
`HEALTHCHECK` (every process of the image would inherit it): compose has the checks.

Rebuild with `--pull` after each release of Node 26: a security fix may come in any of them, and the older ones get
none. `docker-compose.yml` asks for the pull itself (`pull: true`). Do not pin Alpine in the tag: images of Node are
built on its two newest releases only, and the tag of an older one stays at an old Node without an error.

**`docker-compose.yml`**, for local development and CI: `mariadb:12.3.4`, `redis:8.12.0-alpine3.23`, and `migrate`,
`seed`, `api` and `worker` from the image; `minio` (profile `test`) for the tests alone.

- `migrate` then `seed` run once; `api` and `worker` start after them. They read the host's `.env`, with the database
  and Redis hosts replaced by service names.
- MariaDB keeps its root account only, with `APP_DATABASE_PASSWORD`. Redis runs its built-in `default` user with
  `APP_REDIS_PASSWORD` (`--requirepass`), so `.env` has `APP_REDIS_USER=default`. The tests need these broad
  accounts; production makes its own ([§26]).
- The image's services run `read_only` with `cap_drop: [ALL]` and memory limits (`api` 512 MB, `worker` 384 MB,
  `migrate` and `seed` 256 MB); `api` and `worker` share the `upload` volume. Ports on `127.0.0.1` only.
- `docker compose up --wait` returns once `/health/ready` of the API and the worker pass.

**CI** (`.github/workflows/ci.yml`, every push and pull request): lint; tests on MariaDB and Redis service containers
(a service container takes no command, so a step sets the Redis password with `redis-cli CONFIG SET requirepass`, and
another starts MinIO);
`npm audit --omit=dev`; then the image: build, `docker compose up --wait`, `/health/ready`, a stop of `api` and
`worker` that must exit `0`. Node is the newest 26 (`check-latest`), not the one the runner holds.

## 24. What the starter does not do

Beyond the packages of [§2], on purpose: no passwords ([§9]); no GraphQL; no exported `fastify` singleton or
inherited API versions ([§5]); no retries in the HTTP client ([§13]); no upload route ([§14]); no refresh grace window
([§9.4]); no session fingerprinting or per-request activity updates; no service accounts: a service acts for a
person by an API key ([§9.10]); no table of limit violations ([§12]); no quiet hours ([§16]); no cron ([§18]); no
`:own` or `:any` scopes and no group checks in routes ([§10]).

## 25. Optional modules

Each is built in, on when its settings exist or a route asks for it, unless the table marks it a recipe or a script.
[RECIPES](RECIPES.md#remove-a-feature-you-do-not-need) removes one you do not need.

| Module | Notes |
|---|---|
| Realtime: SSE, WebSocket | [§15](#live-updates) |
| One-time codes, contact verification | [§15](#confirming-an-email-or-a-phone) |
| SMS and Telegram channels, failover | [§15](#sms-providers-and-failover), [Telegram](#telegram) |
| reCAPTCHA | [§11](#11-guards-in-one-line) |
| `Idempotency-Key` | [§11](#11-guards-in-one-line) |
| S3 storage | [§14](#14-files) |
| `Deprecation` and `Sunset` headers | a recipe: [RECIPES](RECIPES.md#deprecate-a-route) |
| Cursor pagination | [§6.2] |
| Background tasks | a recipe on `enqueueTask()`: [RECIPES](RECIPES.md#add-a-background-task) |
| `npm run make:module <name>` | a script: [§22] |
| A new language of the notifications | a recipe: [RECIPES](RECIPES.md#add-a-language) |
| Clients without a browser | native apps [§9.9], API keys [§9.10] |
| Telegram Mini App sign-in | [§9.8] |
| Push: FCM, Web Push | [§15](#push) |
| Sign in with Apple | [§9.11] |

## 26. Running in production

### Processes

- API: `node src/server.js`. Worker: `node src/worker.js` with `APP_HEALTH_PORT` (and `--host=0.0.0.0` when probed
  from outside its container) and the rest of the API's env: it sends the notifications, copies provider pictures and
  revokes Apple grants. Migrations first: `node scripts/migrate.js --direction=up`, then `--type=seed --direction=up`.
- `APP_MODE=prod` is the default; dev mode never runs on a public network.
- Set an alert channel ([§16]): without one, failures reach only the log.
- Replicas and several workers are fine. Each process opens up to 10 connections: all pools plus the migrator stay
  below the server's `max_connections`.
- The API and the worker share `upload/` (`/app/upload` in the image). Never share it between deployments: each one's
  cleanup deletes the other's files.

### The database account

| Who | Needs |
|---|---|
| API, worker | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the app's database |
| `migrate`, `seed` | the same, plus the DDL of their files |
| `migrate:verify` | every privilege on `migration\_verify\_%` |

```sql
CREATE USER 'app'@'%' IDENTIFIED BY '<password>';
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
-- only where migrate:verify runs; an unescaped _ matches any character
GRANT ALL PRIVILEGES ON `migration\_verify\_%`.* TO 'app'@'%';
```

- A runtime account with DML only suits the API and the worker; the migration step then names an account with DDL.
- The start requires MariaDB 12.3+ and a `sql_mode` without `ANSI_QUOTES` (or `ANSI`). Keep `binlog_format` at
  `MIXED` (the default) or `ROW`: under `STATEMENT` sign-ins, writes of groups and users and DML in migrations fail.

### TLS to the database

`APP_DATABASE_CA` names the PEM file of the CA that signed the server's certificate (relative to the working
directory; `/etc/ssl/certs/ca-certificates.crt` for a public CA). The pool and the scripts then check the chain and
the name: the certificate must name `APP_DATABASE_HOST`, an IP address in an IP entry of its `subjectAltName`. Without
`APP_DATABASE_CA` the connection is plain TCP. Mount the file: `.dockerignore` keeps `*.pem` out of the image.

### The Redis account

Keys and channels start with `<APP_NAME>:<APP_DATABASE_NAME>:` (`APP_NAME` defaults to the `name` of `package.json`):
two deployments on one Redis need another `APP_NAME` or database name. The least the main user needs:

```text
ACL SETUSER app on ><password> ~<prefix>* &<prefix>* -@all +get +set +mget +getdel +exists +del +unlink +incr +incrby +expire +pexpire +pttl +multi +exec +publish +subscribe +unsubscribe +eval +evalsha +info +ping
```

- `INFO` matters: the cache reads the server's `run_id`, the health check its eviction policy. Managed Redis often
  grants `+@all -@dangerous`, which drops it: add `+info`, or cached reads go to the database.
- A cache Redis of its own needs `get`, `set`, `mget`, `incr`, `unlink`, `multi`, `exec`, `info` and `ping`.
- The `default` user of `docker-compose.yml` may do anything: development only.

### Eviction

- The main Redis runs `noeviction`: it holds session marks, limiter counters, alert state, idempotency records and,
  without a cache Redis, the cache with its table versions, so it needs memory to spare. An idempotency record lives
  `config.idempotency.ttl` (1 h) and takes up to `answerMaxBytes` (16 KiB); a user makes as many as the limiter lets
  through.
- A cache Redis of its own runs a `volatile-*` policy: versions have no TTL, so only entries go. `allkeys-*` would
  evict the versions; `noeviction` would refuse writes when full.

### The proxy in front

The app speaks plain HTTP behind a reverse proxy; [SECURITY](SECURITY.md#the-edge-proxy) has the full contract.

- **TLS ends at the proxy**; the app builds its URLs from `APP_PROTOCOL`, `APP_HOST` and `APP_SITE_HOST`, never from
  headers.
- **Only the proxy reaches the app's port**: `trustProxy: 'loopback,uniquelocal'` believes `X-Forwarded-For` from
  loopback and private ranges (a literal on purpose: with a hop count Fastify 5 trusts nobody).
- **It names the client in `X-Forwarded-For` on every request**: a private-address request without it is internal and
  skips the limiter.
- **It takes headers up to 16 KB** (the refresh answer sets four cookies: a smaller buffer gives `502` after the
  rotation, and the next refresh ends the session) and bodies up to 12 MB.
- It limits by address what the app does not count (unknown paths, preflights), never retries a request, and leaves
  the app's security and CORS headers alone.
- **It passes a stream on unbuffered** (the app sends `X-Accel-Buffering: no`) and waits for it longer than the 25 s
  heartbeat; HTTP/2 to the browser lets one page hold a stream beside its requests.
- **It forwards a WebSocket upgrade** with `Upgrade` and `Connection` over HTTP/1.1: the app takes no WebSocket over
  HTTP/2 (RFC 8441).

```nginx
map $http_upgrade $connection_upgrade {         # in the http block
  default upgrade;
  ''      close;
}

location ~ ^/(api|upload)/ {
  proxy_pass http://127.0.0.1:4173;
  proxy_http_version 1.1;                        # an upgrade needs HTTP/1.1
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr; # behind another proxy: $proxy_add_x_forwarded_for
  proxy_buffer_size 16k;                         # the refresh headers pass 4 KB
  proxy_buffers 8 16k;                           # must grow with proxy_buffer_size
  proxy_read_timeout 60s;                        # above the 25 s heartbeat of a stream or a socket
  client_max_body_size 12m;                      # nginx defaults to 1 MB
}
```

### Signals and grace periods

Signal handlers are set only after a successful start; a normal stop never calls `process.exit()`.

| Process | On `SIGTERM` or `SIGINT` | Grace |
|---|---|---|
| API | new requests get `503`; streams end with a `retry` of 3–13 s, sockets close with `1001`; handlers 5 s, the pool 5 s, alerts in flight 10 s; then Redis | 30 s |
| worker | scheduler and outbox stop within 40 s (runs end at their next batch, unstarted rows go back); then the rest | 1 minute |
| `migrate`, `seed` | `KILL QUERY` on the running statement; exit once the server has undone it (a file with DDL stays dirty) | 1 minute |

### Deploy rules

- Migrations run while the old release still serves, so the schema changes by expand and contract: add what old code
  does not mind (a column, a table, an index); drop in a later release what no running code reads.
- A new task or notification type reaches the worker one release before its producer.
- SMS cost money: keep `callingCodes` and Twilio's Geo Permissions to the countries you serve, and set the provider's
  usage alerts ([SECURITY](SECURITY.md#sms-cost-money)). Twilio reports deliveries only to an https `APP_HOST` that
  reaches `/api/v1/webhooks/twilio` with its path, query, `Content-Type` and body unchanged.
- Run `npm run telegram:webhook` after the first deploy with a bot and whenever its token or `APP_HOST` changes: until
  then Telegram keeps the old address or secret, and every update is lost or `401`. Telegram posts to https on port
  443, 80, 88 or 8443 only.
- A rollback is the previous image (a newer migration passes its `migration` check), never across a contract.
- Back up with `mariadb-dump --single-transaction`: a dump that locks tables over 5 s fails the app's writes
  ([RECIPES](RECIPES.md#back-up-the-database)).

## 27. Dependencies

Each package is here because Node has nothing as good ([§1](#1-philosophy)); `package-lock.json` pins what `npm ci`
installs.

| Package | Version | Why |
|---|---|---|
| `fastify`, `fastify-plugin`, `@fastify/autoload` | 5.12.10, 6.0.1, 6.6.0 | the framework; plugins that reach every route; loading plugins and routes by name |
| `pino`, `pino-pretty` | 10.4.0, 13.2.0 | logs; pretty in dev mode, which the image may run |
| `ajv`, `ajv-formats` | 8.20.0, 3.0.1 | env validation before Fastify starts; route validators |
| `mysql2` | 3.27.0 | the MariaDB driver |
| `ioredis` | 6.2.0 | the Redis client: RESP3, pub/sub, `MULTI`, reconnects |
| `@fastify/swagger`, `@fastify/swagger-ui` | 9.10.0, 6.1.5 | OpenAPI 3.1 and its UI, dev mode only |
| `@fastify/cookie`, `@fastify/jwt` | 11.1.6, 10.2.10 | `Set-Cookie` with `SameSite`; HS256 with a pinned algorithm |
| `@fastify/helmet`, `@fastify/cors` | 13.2.1, 11.4.3 | security headers that follow the browsers; CORS with cached preflights |
| `@fastify/compress`, `@fastify/rate-limit` | 9.4.3, 11.3.1 | br, gzip, deflate; an atomic Redis script with a memory fallback |
| `@fastify/multipart`, `@fastify/static` | 10.1.10, 11.0.0 | forms under limits (`Request.formData()` buffers everything); files with ETag and ranges |
| `@fastify/websocket`, `ws` through it | 11.3.8, 8.23.1 | Node has no WebSocket server; the upgrade runs through Fastify's hooks; `ws` 8.23.0 or newer for the ping-flood fix |
| `sharp` | 0.35.6 | JPEG, PNG and WebP under a pixel cap |
| `nodemailer` | 11.1.0 | SMTP with TLS, STARTTLS and AUTH; no dependencies |
| `eslint`, `@eslint/js`, `@eslint/eslintrc`, `eslint-config-airbnb-base` | 10.17.0, 10.0.1, 3.3.7, 15.0.0 | lint and style (dev); airbnb's peer range stops before ESLint 10, hence `overrides.eslint` |
| `eslint-plugin-import`, `eslint-import-resolver-alias`, `globals` | 2.32.0, 1.1.2, 17.15.1 | import rules, the `#…` aliases, Node globals (dev) |

## 28. Known limits

Left as they are on purpose; each is worth a change once it matters. Security trade-offs:
[SECURITY](SECURITY.md#what-is-not-protected).

- A wait in the pool's queue has no time limit, only a queue length (50).
- A database that went silent without closing the socket holds `BEGIN`, `COMMIT` and `ROLLBACK` forever.
- One transaction per context: a second database's transaction inside hides the first.
- An empty list in `DELETE … RETURNING`, `UPDATE … ORDER BY … LIMIT` or `IN` under `OR`/`NOT` still reads and locks
  every row, and so does one in any `IN` on a server with `semijoin=off` in `optimizer_switch`: skip such a statement
  in code.
- A statement or a migration file over `max_allowed_packet` may get no answer: cut bulk inserts and seeds to it.
- A migration checksum covers every character: editing a comment in an applied file stops `up`.
- `migrate:verify` repeats a file's effects outside its database (`GRANT`, `SET GLOBAL`, other databases) and does not
  compare triggers, procedures, events, sequences or partitions.
- A lost answer to a `COMMIT` bumps no version: entries may be stale until their TTL.
- A cursor page counts the whole filtered list each time. A cursor holds a moment in milliseconds, as the driver reads
  it: a `DATETIME` or `TIMESTAMP` column of more than 3 fractional digits in the order skips rows between pages
  (`DESC`) or repeats them (`ASC`).
- A provider binds its code by PKCE, or by the nonce of a record with `isPkceSupported: false`; one with neither is no
  record. Basic client credentials are form-encoded (RFC 6749 §2.3.1): test a secret with `+`, `/`, `=` or `:` against
  the real endpoint.
- Apple's notifications to the server (`consent-revoked`, `account-deleted`, `email-disabled`) are not taken: a user
  who stops using Sign in with Apple keeps the account and its sessions. A revocation whose task failed is gone: the
  user revokes in the Apple account by hand.
- The message of a code a newer one ended still goes when a worker already holds it, and typing it counts as a wrong
  code; the worker claims rows without priority, so a backlog over 10 minutes cancels codes rather than sending them
  late.
- The daily cap of an address cuts a `+tag` only: dot variants of a Gmail address count as other mailboxes. Sends to
  one mailbox that run at the same moment each see the count before the others, so the cap may pass by their number,
  and `typeDailyLimits` by the transactions in flight (at most the pool connections of the API processes).
- `isEmail()` takes no quoted local part, such as `"anna maria"@example.com`; a domain takes only letters, marks,
  digits, `-` and `_`, any other character only in punycode (`xn--…`), and none that mail servers read as ASCII or
  skip, such as a fullwidth letter. Delivery is the real check.
- An SMS provider takes no idempotency key: a deadline after it took the message makes the retry send it again, unless
  its delivery report came first.
- A delivery report is posted once: one lost (the app or its database down, a refused signature) leaves the state
  `sent`, as does Kyivstar, whose reports the app does not take. A phone has no undeliverable mark: the core texts only
  codes, each to the number it confirms, but a type you add that texts the confirmed phone keeps texting a recycled
  number.
- No send rate per channel: a provider's `429` passes the message to the next provider, and a `429` of the last one
  leaves the row to its backoff, which ignores `Retry-After`. The Bot API takes about 30 messages a second.
- A push device that failed for now while another device of the user took the push misses it: a row keeps no state
  per device.
- The FCM provider reads an `INVALID_ARGUMENT` as a bad token, and deletes the device, by the shape of its details (an
  FcmError without a `google.rpc.BadRequest`), as Google's examples show it, not by a documented contract. It sends
  `message.token`, which Firebase deprecates for `fid`: a Firebase installation ID needs `message.fid` once the
  transition ends.
- Safari refuses a VAPID subject of http or loopback: an `http` `APP_PROTOCOL` or a loopback `APP_HOST` without
  `APP_ADMIN_EMAILS` gets no push to Safari.
- The idempotency guard runs a request again after a 5xx that came past its commit, after its lease
  (`config.idempotency.lease`, 2 min) ran out before the answer, and on another process while Redis is away or
  refuses its writes, and after that until the process that ran it gets its next keyed request or reconnects; the
  keys of a process that dies stay held until their lease ends.
- The captcha goes through Google's legacy `siteverify` with the legacy secret of a v3 key; a token longer than a
  header line nginx takes by default (8 KB) is refused at the proxy.
- A stream gets a notification Redis did not announce at the next catch-up, within about 30 s; a revocation Redis did
  not take lets the streams and sockets of other processes deliver until the session's mark ends (up to 10 minutes),
  as it does for requests, and leaves them open until their next check.
- The caps of streams and sockets count per process, not per cluster; a bulk `notify()` publishes once per call; a dead
  TCP client of a stream lives until a heartbeat fills its buffer or the socket fails.
- A socket keeps the scopes of its upgrade for its life: a handler judges rights by the database. At a shutdown a
  message still running has 1 s (`realtime.closeTimeout`), not the 5 s of a request, before the pool may close.
- An API key deleted, or whose owner is blocked, demoted or deleted, still works up to 2 s; a key has no expiry.
- A native app links no second provider: the system browser holds no session of the app. An exchange whose answer is
  lost after its commit leaves a session nobody holds, counted among the user's 5 until it is the idlest one or ends;
  the retry of its code is a `401`.
- S3 takes path-style addresses and a long-lived key only, no session token. A store without conditional writes
  refuses every put (`If-None-Match: *`); an object has no `nosniff`; `delete` of a missing key says `true`.

[§2]: #2-stack
[§5]: #5-the-app-buildapp-the-context-plugins-routes
[§6.2]: #62-createquery
[§6.3]: #63-the-lexer-and-the-operations-on-sql
[§6.5]: #65-the-cache-versions-of-tables
[§6.7]: #67-migrations
[§7]: #7-schemas-one-source-of-truth
[§8]: #8-the-format-of-answers
[§9]: #9-authentication
[§9.2]: #92-marker-cookies
[§9.4]: #94-refresh-theft-and-races
[§9.5]: #95-sessions-and-devices
[§9.6]: #96-oidc
[§9.7]: #97-dev-sign-in
[§9.8]: #98-telegram-mini-app
[§9.9]: #99-native-apps
[§9.10]: #910-api-keys
[§9.11]: #911-sign-in-with-apple
[§10]: #10-authorization-groups-and-scopes
[§11]: #11-guards-in-one-line
[§12]: #12-rate-limit
[§13]: #13-http-in-and-out
[§14]: #14-files
[§15]: #15-notifications-the-outbox-and-the-worker
[§16]: #16-alerts
[§18]: #18-the-scheduler-and-cleanups
[§19]: #19-time-in-utc
[§20]: #20-more-on-security
[§22]: #22-npm-scripts-and-tests
[§25]: #25-optional-modules
[§26]: #26-running-in-production
[§27]: #27-dependencies
