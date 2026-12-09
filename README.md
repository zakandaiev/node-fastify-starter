# node-fastify-starter

A backend starter for a web app with a frontend of its own: Node.js 26, Fastify 5, MariaDB and Redis, plain JavaScript
with no build step. People sign in through OIDC providers such as Google, Telegram and Apple, from a Telegram Mini App
or by the Sign in with Apple sheet of an iOS app, without passwords. Included: cookie sessions, groups and scopes,
users, files and images on the disk or in S3, email, SMS, Telegram, push (apps by FCM, browsers by Web Push) and inbox
notifications with a user's switches, emails and phones confirmed by a one-time code, SMS providers with failover and
delivery reports, the inbox pushed live over SSE on a Redis bus, a WebSocket kit, reCAPTCHA v3 and `Idempotency-Key` on
chosen routes, a worker with scheduled jobs, alerts, an audit log, health checks, migrations, Swagger, Docker, CI.

## Who it is for

- A browser frontend on the origin of the API (`/api/v1`) or on another host of its site (`APP_SITE_HOST`), and iOS or
  Android apps.
- Sign-in through Google, Telegram, Apple or another OIDC provider, or from a Mini App of your Telegram bot.
- Data in MariaDB 12.3 or newer. Redis 8 only speeds things up: the app keeps working without it.
- Code to read end to end: SQL by hand, JSON Schema in `.js` files, nothing generated at build or run time.

Left out on purpose:

- passwords, TypeScript, a build step, an ORM or a query builder, GraphQL, MySQL or PostgreSQL;
- an upload endpoint: a file comes in the body of the route that writes its row;
- cron expressions: a job runs `{ every: '15m' }` or `{ dailyAt: '03:10' }`, in UTC;
- quiet hours in alerts.

## Quick start

Needs [Node.js](https://nodejs.org/) 26.13+ and [Docker](https://docs.docker.com/get-started/get-docker/) Engine 25+
with Compose (on Windows: Docker in WSL, or [wdt](https://github.com/zakandaiev/wsl-dev-tools) for MariaDB and Redis).
No account at a provider: the dev sign-in makes you the admin.

```bash
git clone https://github.com/zakandaiev/node-fastify-starter.git
cd node-fastify-starter
npm ci
npm run keygen   # run it twice: a different key for each APP_JWT_* line
```

Make it yours: set `name`, `version` and `description` in `package.json` (the name is the app's name in notifications,
Swagger and Redis keys) and the API key `prefix` in `src/config/api-key.js`.

Create `.env` (`.env.example` lists every variable):

```dotenv
APP_MODE=dev
APP_PROTOCOL=http
APP_HOST=localhost:4173
APP_ADMIN_EMAILS=admin@example.com

APP_DATABASE_HOST=127.0.0.1
APP_DATABASE_PORT=3306
APP_DATABASE_NAME=app
APP_DATABASE_USER=root
APP_DATABASE_PASSWORD=dev-db-password

APP_REDIS_HOST=127.0.0.1
APP_REDIS_PORT=6379
APP_REDIS_USER=default
APP_REDIS_PASSWORD=dev-redis-password

APP_JWT_ACCESS_SECRET=
APP_JWT_REFRESH_SECRET=
```

`APP_MODE=dev` turns on Swagger, pretty logs, error details and the dev sign-in (default `prod`). Compose takes this
`.env`: MariaDB with this database and `root` password, Redis with its `default` user and this password, both on
`127.0.0.1` at these ports.

```bash
docker compose up --wait mariadb redis
npm run migrate:up   # the tables
npm run seed:up      # the admin group
npm run dev          # http://localhost:4173, restarts on a change of the code, not of .env
```

MariaDB sets its password and database only on a first start, into an empty volume. If that start ends unhealthy
(`docker compose logs mariadb`), or you change them, run `docker compose down --volumes` and start again.

In another bash terminal (Git Bash when Node runs on Windows), sign in as `APP_ADMIN_EMAILS` (dev mode, this machine
only):

```bash
curl -s http://localhost:4173/api/v1/auth/login-dev \
  -H 'Content-Type: application/json' -d '{"email":"admin@example.com"}'

TOKEN=eyJ…   # data.accessToken of the answer
curl -s http://localhost:4173/api/v1/users -H "Authorization: Bearer $TOKEN"
```

That address joins the seeded `admin` group (`*`: full access); any other gets an account without rights.

Swagger UI: <http://localhost:4173/docs>; Authorize takes the token. Open it on `localhost`, as in `APP_HOST`: a write
from another origin, `127.0.0.1` too, gets `403 ORIGIN_ERROR`.

Next:

- `npm run dev:worker` starts the worker: emails, SMS, Telegram messages, pushes, avatars from the providers, scheduled
  jobs. The API runs without it.
- A frontend: [FRONTEND.md](docs/FRONTEND.md); its dev server goes into `APP_SITE_HOST`, such as `localhost:5173`.
- Real sign-in through Google, Telegram or Apple: set its `APP_OAUTH_*` variables; the redirect URI is in
  [RECIPES.md](docs/RECIPES.md#add-an-oidc-provider).

`npm test` uses the same services (host, port, user and password of `.env`, none blank), with a database and a Redis
key prefix per test file: the database of `.env` stays untouched. Their accounts need rights to create databases,
accounts and ACL users, as those of compose have. The S3 tests also need MinIO: `docker compose up --wait minio`.
Without the services integration tests are skipped; with `CI` set, a skip fails.

## The whole stack in Docker

```bash
docker compose up --wait          # build, migrate, seed, start the API and the worker
curl -s http://127.0.0.1:4173/health/ready
docker compose up --wait --build  # after a change of the code
docker compose down               # stop, keep the data
docker compose down --volumes     # stop and delete the data
```

Same `.env`; compose swaps in its own hosts. Stop `npm run dev` first: both take port 4173. The dev sign-in answers
`404` there: its requests come from the Docker network. Compose is for development and CI; before a public deploy,
read [SECURITY.md](docs/SECURITY.md) and [GUIDE.md](docs/GUIDE.md).

## npm scripts

`npm run <name>`; options go after `--`: `npm run dev -- --port=5000`.

| Script | What it does |
|---|---|
| `dev`, `dev:worker` | The API on `127.0.0.1:4173`; the worker. Restart on code changes, not on `.env` |
| `dev:debug` | `dev` with `--inspect` |
| `start`, `start:worker` | The API; the worker |
| `lint`, `lint:fix` | ESLint; with fixes |
| `test` | Unit and integration tests, on the services of `.env` |
| `test:unit` | Unit tests: no services needed |
| `test:coverage`, `test:watch` | Every test with coverage; every test on each change |
| `check` | `lint`, then `test` |
| `migrate:up` | Applies pending migrations: `--names=a,b`, `--names-exclude=c`, `--dry-run` |
| `migrate:status` | The state of each migration; `--type=seed` for seeds |
| `migrate:make` | Creates an up and a down file: `--names=invoices` |
| `migrate:verify` | Compares the live database with one built from the files |
| `migrate:down` | **Destroys data.** Rolls back the last batch, or `--names` |
| `migrate:fresh` | **Destroys data.** Drops the database, migrates it again; dev mode only, no seeds |
| `seed:up` | Applies pending seeds: the `admin` group |
| `seed:down` | **Destroys data.** Rolls back the last batch of seeds |
| `job` | Runs a scheduled job once: `--name=session.cleanup` |
| `keygen` | Prints a random key for a JWT secret, a push key (`--fcm=<file>`, a service-account JSON; `--vapid`) or the key of Sign in with Apple (`--apple=<.p8 file>`) |
| `api:index` | Regenerates `docs/CORE-API.md` |
| `make:module` | Writes a module of rows each user owns, with its tests: `npm run make:module invoices`; `--dry-run`, `--singular=invoice` |
| `alert:test` | **Sends for real.** A test message to every configured alert channel |
| `telegram:webhook` | **Changes the bot for real.** Gives Telegram the address and the secret of this app's webhook |

## Folders

```text
src/
  server.js, worker.js  # entry points: the API; the worker, without Fastify
  app.js                # buildApp({ config }): plugins and routes
  config/               # env and every value one may tune
  enums/                # closed lists: error codes, scopes, cookies, jobs
  utils/                # pure functions
  schemas/              # JSON Schema as .js; entity/: one file per entity
  core/                 # db, redis, cache, auth, authz, upload, outbox, scheduler, realtime, alert…
  modules/              # domain rules: <name>.service.js, <name>.repository.js; handlers.js: what the worker runs
  plugins/              # global behaviour, in the order of their number
  routes/v1/            # a folder per prefix: index.js (routes), controller.js (handlers)
migrations/             # NNNN_name.up.sql, NNNN_name.down.sql; seed/ for seeds
public/                 # served at / in dev mode only
scripts/                # migrate, job, keygen, api-index, make-module, alert-test, telegram-webhook; templates/
tests/                  # unit/ without services, integration/ on MariaDB and Redis
```

A new module: `npm run make:module <name>` writes one; [RECIPES.md](docs/RECIPES.md#add-a-module) says what it writes and
how to grow it.

## Docs

- [GUIDE.md](docs/GUIDE.md): how the core works, its conventions and why, production, optional modules.
- [RECIPES.md](docs/RECIPES.md): a module, a file field, a WebSocket route, a deprecated route, a notification, a
  language, a background task, a job, a sign-in provider, an alert channel, an SMS provider, removing a feature, a
  backup.
- [SECURITY.md](docs/SECURITY.md): what is protected, what is not, what the proxy in front must do.
- [FRONTEND.md](docs/FRONTEND.md): the contract for a browser frontend and native apps.
- [CORE-API.md](docs/CORE-API.md): the exports of `src/core` and `src/utils`.
- [adr/](docs/adr/): the decisions, each with its reason.

## License

[MIT](LICENSE)
