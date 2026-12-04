# Recipes

Steps for the common changes; the reasons are in [GUIDE.md](GUIDE.md), the functions to reuse in
[CORE-API.md](CORE-API.md). Each recipe ends with `npm run lint && npm test`, plus `npm run api:index` after a new
export of `src/core` or `src/utils`.

## Add a module

Copy `notifications` for the reads of rows a user owns, `users` for rows managed for others and `PATCH /me`, `groups`
for an insert: `src/modules/`, `src/routes/v1/` and their tests.

### 1. The table

`npm run migrate:make -- --names=invoices` makes empty `migrations/<version>_invoices.up.sql` and `.down.sql`:
write `DROP TABLE invoices;` into the down file, and into the up file the table below, after the
[rules of a table](GUIDE.md#68-conventions-of-the-schema); the code gives the `id` (`uuidv7()`):

```sql
CREATE TABLE invoices (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  number VARCHAR(32) NOT NULL,
  title VARCHAR(200) COLLATE utf8mb4_uca1400_ai_ci NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status COLLATE utf8mb4_nopad_bin IN ('draft', 'paid')),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoices_number (number),
  KEY idx_invoices_user (user_id, created_at),
  CONSTRAINT fk_invoices_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Invoices of users';
```

Add the table to `TABLE` of `src/enums/table.js` and to `TABLE_DEPENDENTS` under each table whose delete reaches it by
`CASCADE` or `SET NULL` (`users` here), each unique index to `UNIQUE_INDEX` of `src/enums/unique-index.js`. Run
`npm run migrate:up`, then `npm run migrate:verify`: it also reports a constraint the server had to name.

### 2. The entity schema

`src/schemas/entity/invoice.js` feeds validation, Swagger, filters and sorts. Copy `user.js`: `properties`
(camelCase fields from `#schemas/common/field.js` in the order of the columns, each as long as its column:
`text('Title', { maxLength: 200 })`), `filters` and `sort` for a list (each order ends with `id`), `unique`
(`{ [UNIQUE_INDEX.INVOICES_NUMBER]: 'number' }`: a duplicate is `422` on `number`), `example`.

### 3. The enums

Rows managed for others get a scope per action in `src/enums/scope.js` (`invoices:read`, `invoices:manage`,
`invoices:*`), each in `SCOPE_CATALOG`; own rows need none: `{ auth: true }` and `user_id = :userId` in every
statement. A sensitive change gets an audit action (`src/enums/audit-action.js`); a conflict the client tells apart, an
error code with its `ERROR_CATALOG` entry (`src/enums/error-code.js`).

### 4. The repository

```js
const LIST_SQL = 'SELECT … FROM invoices WHERE user_id = :userId';

const query = await createQuery(LIST_SQL, { userId })
  .filter(invoiceSchema, payload)
  .sort(invoiceSchema, payload)
  .paginate(payload)
  .cache({ tables: [TABLE.INVOICES] })
  .execute();

return query.getAll();
```

A cached read names every table it reads. Writes go through `insertReturning`, `updateReturning`, `upsert`,
`deleteByIds` (a cleanup's: it checks no owner) or `createQuery(sql).cache({ tables })`, which bump the cache of the
table and its dependents; any other write leaves it stale. Values are bound (`:id`); column names come from the code,
never from the request.

### 5. The service

`invoices.service.js` holds the rules, without HTTP.

- A public function is `async` and checks its arguments first: `assertUuid(id, 'readInvoice({ userId, id })', 'an
  invoice')` of `#utils/id.js` rejects with a `TypeError`. A refusal is an `AppError(ERROR_CODE.…)`.
- `PATCH`: `buildPatch(input, { allowed })` (a missing key is kept, `null` clears, nothing is `409 NO_CHANGES`). In
  `withTransaction()`, lock the row (`SELECT … WHERE id = :id AND user_id = :userId FOR UPDATE`), compare it with
  `diff()` of `#utils/object.js`, and write only what changed, or return the row as it is.
- A change of users, their groups or sessions runs in `withTransaction(fn, SESSION_TRANSACTION)`: users locked first
  (`lockUsers()`, `lockAccount()`, `lockActorAndUser()`), rights judged under that lock by `assertActorHolds()`, not
  by the token.
- `writeAudit()` in the same transaction, its `meta` without emails or names; Redis, HTTP and mail in `afterCommit()`.
- A status that ends access is an action that revokes the sessions (`revokeAllSessions()`), not a `PATCH` field.

### 6. The routes

`src/routes/v1/invoices/` serves `/api/v1/invoices`. `index.js` gives each route a schema and a `security`, or the app
does not start: `fastify.post('/', { schema: postInvoiceSchema, security: { auth: true } }, postInvoice)`.
`{ auth: false }` is public; `scopes: ['a', 'b']` takes either, `[['a', 'b']]` both; `apiKey: true` beside `scopes` lets
an [API key](GUIDE.md#910-api-keys) call the route. `controller.js` holds each handler with its schema:

```js
export async function postInvoice(request, reply) {
  return reply.created(await createInvoice({ userId: request.user.id, input: request.body }));
}

export const postInvoiceSchema = createSchema(invoiceSchema)
  .meta({ tags: ['Invoices'], summary: 'Create an invoice' })
  .body(['number', 'title'], { required: ['number', 'title'] })
  .response(HTTP_STATUS.CREATED, { data: Object.keys(invoiceSchema.properties) })
  .defaultResponses()
  .build();
```

- `.body(keys, { required })` requires nothing by default; a `PATCH` takes `{ isPatch: true }` and no `required`.
- A list: `createSchema(invoiceSchema, paginationSchema)`, `.query(['status', 'sort', 'limit', 'offset'])`,
  `.response(HTTP_STATUS.OK, { data, format: 'array' })`, `reply.list(query.getAll())`.
- `data` filters what leaves; answer through `reply.ok`, `reply.list`, `reply.created`, `reply.noContent` only.
- `.defaultResponses()` adds no `409`: `.response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.…] })` names yours.
- A row of another user is `404`, as is a path id that is no UUID: `.params(['id'])` checks it. Cookies are set after
  the commit (`deleteMe`).

### 7. The tests

Copy the `notifications` or `users` tests of `tests/unit/routes/`, `tests/integration/routes/` (a database per file from
`createTestDb()`; races with `Promise.all` and `testDb.openKeeper`) and `tests/integration/modules/`, with the helpers
of `tests/helper/`. `tests/integration/schemas/entity.test.js` gets a case that compares the schema with the table, the
columns the API hides (`user_id`) listed apart, as `SESSION_UNTOLD_COLUMNS` is. A new name joins the lists kept by hand:

- `REPOSITORY_MIGRATIONS` and `REPOSITORY_TABLES` of `tests/helper/migration.js`, in file order; each text column in
  `TEXT_COLLATIONS` (`HUMAN` or `MACHINE`) of `tests/integration/migrations.test.js`;
- `tests/unit/enums/table.test.js`; a table a delete of `users` or `groups` reaches, also `USERS_REACH` or
  `GROUPS_REACH` of `tests/integration/core/{cache,db/helper-cache,db/query-cache}.test.js`;
- a value of `UNIQUE_INDEX`, `SCOPE`, `AUDIT_ACTION` or `ERROR_CODE`, its test in `tests/unit/enums/` (`unique-index`,
  `auth`, `error-code`); a scope also `SORTED_CATALOG_CODES` of `tests/integration/routes/groups.test.js`; a `unique`
  map also `tests/unit/core/schema/unique.test.js`.

## Add a file field to a route

A file comes in the body of the route that writes its row, and the row keeps its storage key. Copy `avatar` of
`PATCH /api/v1/users/me` (`src/routes/v1/users/`, `updateOwnProfile()`). The mechanics: [GUIDE](GUIDE.md#14-files);
the client side: [FRONTEND](FRONTEND.md#files).

1. **The column** `avatar_key VARCHAR(64) NULL`, with a comment and an index: the key, never the URL. The entity schema
   gives `avatarUrl: nullable(url('…'))` instead; `tests/integration/schemas/entity.test.js` lists the URL as computed
   and the key as untold.
2. **`STORAGE_KEY_COLUMNS`** of `src/enums/table.js` and its unit test name the column: **`storage.cleanup` deletes
   every file older than a day that no listed column names.**
3. **The option** `files`, beside `security` on a `POST`, `PUT` or `PATCH` route:

   ```js
   files: { fields: { avatar: { maxSize: fastify.config.upload.avatarMaxSize, mime: [...IMAGE_INPUT_TYPES], image: IMAGE_PROFILE.AVATAR } } },
   ```

   A field takes `maxSize`, `mime` (types of `MIME_WHITELIST`), `image` (a profile, for images only) and `max` (above
   1, a list); `totalMaxSize` and `maxFiles` bound the body. Sizes live in `src/config/upload.js` (and `CONFIG_KEYS` of
   `src/core/upload/options.js`), profiles in `src/enums/image-profile.js` and `config.upload.image.profiles`. A wrong
   option stops the start.
4. **The body schema** leaves the file field out: the core adds it, `null` in JSON (removes the file), files or the
   text `null` in a form.
5. **The handler:**

   ```js
   export async function patchMe(request, reply) {
     const user = await commitUploadedFiles(request, () => updateOwnProfile({
       userId: request.user.id,
       input: request.body,
       avatar: request.uploadedFiles?.avatar,
     }));

     return reply.ok(user);
   }
   ```

   `request.uploadedFiles` holds `{ key, url, mime, size }` by field (`width`, `height` for an image): `{}` for a form
   without files, `null` for JSON. `commitUploadedFiles()` keeps the files once the service commits; a failed request
   removes them.
6. **The service** takes the file as an argument of its own, its key joining the patch: a file alone is a change. It
   reads the old key under the lock of the row and removes a replaced or deleted file with
   `afterCommit(() => getStorage().delete(oldKey))`. The repository maps a key to `getStorage().url(key)`, or `null`.
7. **The tests** take `textPart`, `filePart`, `withForm`, `createImage(64, 48)`, `listStored(root)` and
   `removeTestUploads()` (in `after()`) of `tests/helper/multipart.js`, and `openUploadApp(t, testDb)` of `route.js`, a
   storage root of its own. Prove JSON and form alike, `null` and a missing field, the replaced and deleted files gone,
   no EXIF, and no file left by a refusal.

## Add a WebSocket route

A socket carries messages both ways: the page asks, the server answers and pushes ([GUIDE](GUIDE.md#live-updates)).
What a page must not miss is a feed over SSE, as the inbox is. The core has no socket route: this one is the chat of a
`rooms` module made by [Add a module](#add-a-module), whose entity `roomMessage` has `id`, `roomId`, `userId`, `text`
and `createdAt`. The page side: [FRONTEND](FRONTEND.md#live-updates).

1. **The names**: the types of `src/enums/room.js`; `error` is taken by the frames of a failure.

   ```js
   export const ROOM_MESSAGE = Object.freeze({ JOIN: 'room.join', SAY: 'room.say' });
   export const ROOM_EVENT = Object.freeze({ MESSAGE: 'room.message' });
   ```

2. **The service** keeps the sockets of its process by room, in a `Map`. `enterRoom({ socket, roomId })` reads the last
   messages of a room the user is in (`user_id` in the `WHERE`, `404` otherwise) and adds the socket;
   `addRoomMessage({ userId, roomId, text })` inserts the row and, in `afterCommit()`, pushes it to the sockets of the
   room: `socket.send(ROOM_EVENT.MESSAGE, message)`; `leaveRooms(socket)` drops the socket. That reaches one process:
   with replicas, publish the room id after the commit on a channel of the module, and let each process read the new
   rows and push them, as `wakeStreams()` of `src/core/realtime/bus.js` does for the streams.
3. **`controller.js`** holds each handler with its schema right below, then the socket:

   ```js
   const MESSAGE_FIELDS = Object.keys(roomMessageSchema.properties);

   export function joinRoom(socket, { roomId }) {
     return enterRoom({ socket, roomId });
   }

   export const joinRoomSchema = createSchema(roomMessageSchema)
     .body(['roomId'], { required: ['roomId'] })
     .response(HTTP_STATUS.OK, { data: MESSAGE_FIELDS, format: 'array' })
     .build();

   export function sayInRoom(socket, { roomId, text }) {
     return addRoomMessage({ userId: socket.user.id, roomId, text });
   }

   export const sayInRoomSchema = createSchema(roomMessageSchema)
     .body(['roomId', 'text'], { required: ['roomId', 'text'] })
     .response(HTTP_STATUS.OK, { data: ['id', 'createdAt'] })
     .build();

   export const roomMessageEventSchema = createSchema(roomMessageSchema)
     .response(HTTP_STATUS.OK, { data: MESSAGE_FIELDS })
     .build();

   export const roomSocket = defineSocket({
     messages: {
       [ROOM_MESSAGE.JOIN]: { schema: joinRoomSchema, handler: joinRoom },
       [ROOM_MESSAGE.SAY]: { schema: sayInRoomSchema, handler: sayInRoom },
     },
     events: { [ROOM_EVENT.MESSAGE]: roomMessageEventSchema },
     onClose: leaveRooms,
   });
   ```

   - A handler gets the `socket`, `{ user: { id }, params, query, send }`, and the `data` its `body` checked
     (`undefined` without a `body`). What it returns answers a message with an `id`, cut by the `200`
     (`.response(200)` alone answers `data: null`); what it throws is an error frame, and the socket stays.
   - It runs in the context of the upgrade, outside any transaction, one message of the socket at a time. The socket
     has no scopes: judge rights by the database.
   - `onOpen(socket)` runs before the first message and may send; `onClose(socket)` runs once, after every message
     that still runs, and sends nothing. `defineSocket()` checks the definition when the module loads.
4. **`index.js`** declares a `GET`, here `/api/v1/rooms/socket`:

   ```js
   export default async function useRoomRoutes(fastify) {
     fastify.get('/socket', {
       websocket: true,
       security: { auth: true, rateLimit: fastify.config.rateLimit.routes.stream },
     }, roomSocket);
   }
   ```

   It needs `auth: true` and a limit of its own. `scopes` and a schema of `params`, `query` or `headers` are checked at
   the upgrade; a body or response schema stops the start.
5. **The tests** declare the route on the built app before `listen()` and talk to it through `openSocket()` and
   `upgradeRaw()` of `tests/helper/websocket.js`: copy `tests/unit/core/realtime/socket.test.js`, and
   `tests/integration/realtime/socket.test.js` for a handler that writes. Prove an answer cut by its `200`, the push to
   another socket of the room, an error frame for invalid `data`, and `404` for a room the user is not in.

## Add a notification type

A notification is a row of `notifications` per channel: `web` is the inbox, `email`, `sms` and `telegram` go through the worker
([GUIDE](GUIDE.md#15-notifications-the-outbox-and-the-worker)). Copy `user.welcome`.

1. **The name**: `INVOICE_PAID: 'invoice.paid'` in `src/enums/notification-type.js`.
2. **The template** `src/core/notification/templates/invoice-paid.js`, listed in `NOTIFICATION_TEMPLATES`, exports by
   default `{ example, web, email }`. `web(payload, locale, { timeZone })` gives `{ title, body, url }` (no `web`, no
   inbox entry); `email(payload, locale, { timeZone })` gives `composeEmail(title, blocks, { locale })`, or `null` to
   cancel the row; `sms(payload, locale, { timeZone })` gives `{ text }` of at most 70 characters, one segment in any
   language (`composeSms()` of `src/core/notification/sms.js` cuts the app name to fit); `telegram(payload, locale,
   { timeZone })` gives `composeTelegram(title, paragraphs, { url })` of `src/core/notification/telegram.js`, at most
   4,096 characters. Texts for each `LOCALE`,
   moments through `formatDateTime()`. Rows render at each send and read: a field an older payload lacks gives a
   neutral text, never a throw. `isAddressable: true` lets it go to an address of its own (`to: { userId, email }`,
   `{ userId, phone }` or `{ userId, telegramChatId }`), as a code does; `isMutable: true` lets a user's switches silence it, never a security notice
   or a code; `payload.expiresAt` cancels a row not sent by then.
3. **The event** calls `notify()` inside its `withTransaction()`; `payload.secret` reaches the send alone:

   ```js
   await notify({
     to: { userId },
     type: NOTIFICATION_TYPE.INVOICE_PAID,
     payload: { number, amount, secret: { downloadToken } },
     channels: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
     dedupKey: `invoice-paid:${invoiceId}`,
   });
   ```

   Deploy the worker that knows a type before the API that writes it: until then its rows wait, and
   `outbox.stuck_check` reports them.
4. **The tests**: `tests/unit/core/notification/render.test.js` renders both locales, the example and an empty payload
   (a type without `web`, or with a `null` email, needs a case of its own); the type joins
   `tests/unit/enums/notification.test.js`; the event writes its rows, none when it fails (`account.test.js`). Dev mode
   shows the email at `GET /api/v1/dev/notifications/invoice.paid/email?locale=uk`.

## Add a scheduled job

The scheduler runs in the worker ([GUIDE](GUIDE.md#18-the-scheduler-and-cleanups)). Copy `session.cleanup`
(`deleteEndedSessions()` of `src/core/auth/session.js`).

1. **The name**: `INVOICE_REMINDER: 'invoice.reminder'` in `src/enums/job.js`.
2. **The work**: a function of the domain does one batch and returns its count. A cleanup selects
   `id … FORCE INDEX (…) ORDER BY …, id LIMIT :limit FOR UPDATE SKIP LOCKED`, then `deleteByIds(table, ids)`, in
   `withTransaction(fn, { isolation: ISOLATION_LEVEL.READ_COMMITTED, retry: true })`, ages on the clock of the database
   (`CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND`). A writer that reaches those rows through another
   index goes by the primary key (ids read without a lock, then `UPDATE … FORCE INDEX (PRIMARY) WHERE id IN (:ids)`) or
   retries (`retryOnLockConflict()`); otherwise it deadlocks with the cleanup. Where a claim with `SKIP LOCKED` reads
   the same index, as in the outbox, the cleanup reads its ids without a lock and locks only them by the primary key: the
   first row past a locked range stays locked until the commit, and the claim passes it over.
3. **The record and the settings**: the core imports no module, so the worker and `npm run job` merge the records of
   the module with `JOB_HANDLERS`:

   ```js
   // src/modules/invoices/invoices.service.js
   export const INVOICE_JOB_HANDLERS = Object.freeze({
     [JOB.INVOICE_REMINDER]: Object.freeze({
       run: ({ settings, signal }) => runBatches(({ limit }) => remindUnpaid({ limit }), { ...settings, signal }),
       requires: ['batchSize', 'maxBatches'],
     }),
   });

   // src/worker.js
   const handlers = Object.freeze({ ...JOB_HANDLERS, ...INVOICE_JOB_HANDLERS });

   assertScheduleConfig(config, { handlers });
   state.scheduler = startScheduler(context, { handlers });

   // scripts/job.js, in runUntilSignal()
   return await runJobOnce(name, { handlers, signal: controller.signal });

   // src/config/schedule.js, under jobs
   [JOB.INVOICE_REMINDER]: { schedule: { dailyAt: '08:00' }, timeout: '10m', batchSize: 500, maxBatches: 20 },
   ```

   `run({ settings, slot, signal, cursor })` resolves with `{ count, isCapped, cursor }`; a throw fails the run with an
   alert. `signal` ends at the `timeout` and when the worker stops: check it between batches, as `runBatches()` does. A
   record may add `isResumable: true` (a run gets the last `cursor`) and `isEnabled(config)` with `offReason`. A
   schedule is `{ every: '15m', offset: '7m' }` or `{ dailyAt: 'HH:MM' }` in UTC; without settings a job is off.
4. **The tests**: the batch touches only its rows, within `limit` (`session-cleanup.test.js`); point
   `tests/unit/core/scheduler/jobs.test.js` at the merged map; the job joins `tests/unit/enums/job.test.js` and
   `tests/unit/config/schedule.test.js`. `npm run job -- --name=invoice.reminder` runs it once.

## Add an OIDC provider

A provider is a record of `PROVIDERS` in `src/config/oauth.js`, and must give the authorization code flow with PKCE
(`S256`) and an `id_token` from its token endpoint. Copy `google` or `telegram`.

1. **The record**, in the order of the sign-in buttons; `<issuer>/.well-known/openid-configuration` gives the URLs and
   the auth methods:

   ```js
   {
     id: 'corp-sso',
     name: 'Corporate SSO',
     issuers: ['https://sso.example.com/realms/corp'],
     authorizationUrl: 'https://sso.example.com/realms/corp/protocol/openid-connect/auth',
     tokenUrl: 'https://sso.example.com/realms/corp/protocol/openid-connect/token',
     scope: 'openid email profile',
     authorizationParams: {},
     clientAuthentication: CLIENT_AUTHENTICATION.BASIC, // or CLIENT_AUTHENTICATION.POST
     claims: {
       subject: 'sub',
       email: 'email',
       isEmailVerified: 'email_verified',
       firstName: ['given_name', 'name'],
       lastName: 'family_name',
     },
   },
   ```

   - `id` names the routes, the variables and `user_identities.provider`: `^[a-z][a-z0-9-]{0,31}$`, no name of
     `AUTH_ROUTE`. Never change it once people sign in with it. `miniApp.providerId` names a record by it, one whose
     claims read no `email` or `isEmailVerified` ([GUIDE](GUIDE.md#98-telegram-mini-app)).
   - `issuers`: every `iss` the `id_token` may hold. `authorizationUrl` and `tokenUrl` are `https` without credentials
     (`http` on loopback only). `scope` holds `openid`; `authorizationParams` adds text parameters, none the flow sets.
   - `claims.subject` (required) is a stable id; `firstName` and `lastName` may list claims, the first usable wins.
   - With `claims.picture`, `pictureHosts` names the hosts of the picture and its redirects, and the worker copies it
     into an empty avatar; `pictureSize` (`{ pattern, replacement }` with `{size}`) asks for the size of the avatar.

   **`isEmailVerified` names only a claim by which the provider vouches that the person owns the address:** a confirmed
   email signs into the account that holds it, and an address of `APP_ADMIN_EMAILS` makes an admin.
2. **The credentials**: register `<APP_PROTOCOL>://<APP_HOST>/api/v1/auth/<id>/callback`, then set
   `APP_OAUTH_<ID>_CLIENT_ID` and `APP_OAUTH_<ID>_CLIENT_SECRET` (the id in upper case, `_` for `-`); add both, empty,
   to `.env.example`.
3. **On** with both set: `GET /api/v1/auth/<id>` and its `/callback`, an entry in `GET /api/v1/auth/providers`, the id
   in the start line `Sign-in is set up`; off, its paths are `404`. Half of the credentials, or a record out of these
   rules, stops the start.
4. **The tests**: the record joins `tests/unit/config/oauth.test.js`; test `readProviderProfile(record, claims)` with
   claims as the provider writes them; end to end, `createMockProvider()` and `signInThroughProvider()` of
   `tests/helper/oauth.js` walk the flow (`tests/integration/routes/oauth.test.js`). By hand: the `.env` of the
   [quick start](../README.md#quick-start), then `/api/v1/auth/<id>` in a browser.

## Add an alert channel

The core builds, dedupes and throttles an alert once ([GUIDE](GUIDE.md#16-alerts)); a channel renders it for its
receiver and sends it. Copy `slack` for JSON to a secret address, `telegram` for an API with a token.

1. **The name**: `CHAT: 'chat'` in `src/enums/alert-channel.js`, the key of its settings, result and log lines.
   The channel is on while its settings are there.
2. **The settings**: `APP_ALERT_CHAT_URL: WEB_URL` in `ENV_SCHEMA` of `src/config/env.js` (a token gets a format in
   `FORMATS`, variables that work only together go into `dependencies`), the variable empty in `.env.example`, and
   `chat: readWebhook(env.APP_ALERT_CHAT_URL)` under `channels` of `src/config/alert.js`.
3. **The record** `src/core/alert/channels/chat.js` joins `ALERT_CHANNELS` of `channels/index.js`:

   ```js
   export const chatChannel = Object.freeze({
     name: ALERT_CHANNEL.CHAT,
     render,
     send(rendered, options) {
       return sendWebhook(rendered, { ...options, channel: ALERT_CHANNEL.CHAT });
     },
   });
   ```

   - `render(message)` is synchronous: `icon`, `title`, `isSilent`, `suppressedCount` and `blocks` in, the body of the
     receiver out, through `renderBlocks()` and `readFooter()` of `markup.js`.
   - `send(rendered, { settings, config })` resolves with `delivered()` or `notDelivered(reason, …)` of `delivery.js`,
     never throws. A webhook calls `sendWebhook()`, its variable in `ENV_NAMES` of `webhook.js`; an API calls
     `fetchUpstream()` with `timeout: config.alert.sendTimeout`, the token in `secrets`, `isAddressSecret: true` when
     the address is the secret.
   - Keep to the receiver: its longest message (Telegram 4096 characters, Slack 4000, Discord 2000), all markup
     escaped (`breakBacktickRuns()` in a code block), no mentions, `isSilent` without a sound.
4. **The tests**: `tests/unit/core/alert/channels.test.js` against `createAlertReceiver(t, respond)` of
   `tests/helper/alert.js`, no secret in the log; the variable in `tests/unit/config/alert.test.js` and `env.test.js`.
   On a server, `npm run alert:test` sends a silent alert to every channel for real and exits `1` when one fails.

## Add an SMS provider

The `sms` channel tries its providers in the order of `failover` ([GUIDE](GUIDE.md#sms-providers-and-failover)).
Copy `twilio` for a provider that posts delivery reports, `kyivstar` for one with an OAuth token.

1. **The name**: `ACME: 'acme'` in `src/enums/notification-provider.js`.
2. **The settings**: its variables in `ENV_SCHEMA` (formats, and `dependencies` so that all or none of the required
   ones are set) and `.env.example`; `[NOTIFICATION_PROVIDER.ACME]: readAcme(env)` under `sms.providers` of
   `src/config/notification.js`, `null` without them, and its id in `failover` where it should come.
3. **The record** `src/core/notification/providers/acme.js` joins `NOTIFICATION_PROVIDERS`:
   - `callingCodes`: the first digits of the numbers it reaches, or `null`; `maxCalls`: the most calls of one send
     (the start checks the chain against the lease of the worker).
   - `send(message, recipient, { settings, config, notificationId, expiresAt })` calls `fetchUpstream()` with
     `timeout: config.notification.channelTimeout` and the credentials in `secrets`, resolves `{ providerMessageId }`,
     and throws a `ProviderRefusal` with the status and the provider's code on a refusal, never its text.
   - `classify(error)`: `permanent` only for the recipient itself, `refused` for what a person must fix, `temporary`
     for its `429` and `5xx`; `classifyWayFailure()` for the rest.
   - With reports: `webhook: { mediaType, query, body }`, where `query` names the row id the send puts on the address
     of `readWebhookUrl()`; `verifyWebhook(request, { settings, config })` over that address and `request.rawBody`,
     kept for a form only (another media type needs its own parser in `src/routes/v1/webhooks/index.js`);
     `parseWebhook(request)` giving a list of `{ notificationId, providerMessageId, isDelivered, reason, isAppFailure }`,
     empty for a status to ignore. The route `POST /api/v1/webhooks/acme` follows.
4. **The tests**: `tests/unit/core/notification/` against `createSmsReceiver(t, respond)` of `tests/helper/sms.js`:
   the request it sends, each refusal it classifies, the signature of a report.

## Remove a feature you do not need

Turn a part off first: an optional part runs only with its settings. Remove its code only to be rid of it, and all of
it: what is left fails the start, the linter or a test, which names it. A table or a column goes with a new migration
whose down file makes it again; names leave their enums, variables `ENV_SCHEMA`, its `dependencies` and
`.env.example`, packages go with `npm uninstall`. End with `npm run migrate:verify`, and fix [FRONTEND.md](FRONTEND.md)
when the API changed. The dev sign-in needs no removal: it exists only with `APP_MODE=dev`.

- **A sign-in provider** is off while its `APP_OAUTH_<ID>_*` variables are empty: its routes are `404`. Gone: its
  record in `src/config/oauth.js` (when `miniApp` names it, `miniApp: null` or the Mini App sign-in removed first: its
  route stays), its lines in `.env.example`, then the tests `npm test` names. Its `user_identities` rows stay and sign
  nobody in.
- **The Telegram Mini App sign-in** is off while `config.oauth.miniApp` is `null` or `APP_TELEGRAM_BOT_*` is empty:
  its route is `404`. Gone: `miniApp` of `src/config/oauth.js` with `assertMiniApp()` of
  `src/core/auth/oauth/provider.js`, `initDataMaxLength` of `SCHEMA_LIMITS`, `src/core/auth/mini-app.js` (the picture
  task goes back to `findEnabledProvider()`), `src/core/telegram/init-data.js`, the route of `src/routes/v1/auth/` with
  `MINI_APP_PATH`, `postMiniApp` and its schema, `readMiniAppLimitKey()`, the Mini App of the start lines,
  `signInitData()` of `tests/helper/telegram.js` and the tests that name them. `bodyKey` of `security.rateLimit` stays,
  and `parseFormText()` while SMS uses it.
- **Email notifications** are off while `APP_SMTP_*` is empty: web, SMS and Telegram rows only. Gone: `channels/email.js` and
  `email.js` of `src/core/notification/`, the `email` of each template, `EMAIL` of `NOTIFICATION_CHANNEL` and what
  names it (`NOTIFICATION_CHANNELS`, `MESSAGE_FIELDS`, `ACCOUNT_CHANNELS`, your `notify()` calls), the email previews of
  `src/routes/v1/dev/`, `email` of `src/config/notification.js`, `nodemailer`, and the tests
  `grep -rliE "smtp|NOTIFICATION_CHANNEL\.EMAIL" tests` lists; `channelTimeout` with its check in `assertWorkerConfig()`
  only once SMS and Telegram are gone too. `channels/failure.js` stays: the drain reads it. The email confirmation goes
  first, and a migration drops `users.email_undeliverable_at` and `is_email_muted`, with the template
  `user.email_undeliverable`, the link `email` of the config and `isEmailMuted`.
- **SMS** are off while no `APP_SMS_*` provider is set: the phone code routes are `404`, `DELETE /api/v1/users/me/phone`
  stays. A provider goes with its record, its settings and its id in `failover`. All of SMS goes with
  `src/core/notification/{sms,report}.js`, `channels/sms.js`, `providers/`, `src/routes/v1/webhooks/`, `SMS` of
  `NOTIFICATION_CHANNEL` and what names it, `src/enums/notification-provider.js`, `src/core/http/access-token.js`, the
  template `user.verify_phone`, `PHONE` of `CONTACT_TYPE`, the phone functions of the users service and their routes,
  `sms`, `tokenRefreshMargin` and `defaultTokenLife` of the config, `typeDailyLimits`, `parseFormText()` once the Mini
  App sign-in is gone too, `isSmsMuted`; a migration drops `users.phone`, `phone_verified_at` and `is_sms_muted`, and
  the four delivery columns of `notifications` once Telegram is gone too. While Telegram is there, `providers/` without
  `twilio.js` and `kyivstar.js`, `src/enums/notification-provider.js` and `src/routes/v1/webhooks/` stay, rid of the
  SMS providers: the outbox records each Telegram send in `provider` and `provider_message_id`.
- **Telegram** is off while `APP_TELEGRAM_BOT_*` is empty: the link route, the webhook and the Mini App sign-in are
  `404`, `DELETE /api/v1/users/me/telegram` stays. The Mini App sign-in goes first. Gone:
  `src/core/notification/telegram.js`, `channels/telegram.js` and `providers/telegram.js`, the `telegram` of each
  template with `user.telegram_linked`, `user.telegram_unlinked` and `user.telegram_undeliverable`, `TELEGRAM` of
  `NOTIFICATION_CHANNEL` and `NOTIFICATION_PROVIDER` and what names it, `src/modules/users/telegram.service.js` with its
  routes and the webhook's, `scripts/telegram-webhook.js`, `telegram` and the link `telegram` of
  `src/config/notification.js`, `isTelegramMuted`; a migration drops the `telegram_*` columns and `is_telegram_muted` of
  `users`. `src/core/telegram/bot-api.js` stays while the alert channel uses it.
- **The captcha** is off while `APP_RECAPTCHA_SECRET` is empty: routes with `security.captcha` check nothing. Gone:
  `src/plugins/145.captcha.js`, `src/core/captcha/`, `src/config/captcha.js`, `src/enums/captcha-{action,refusal}.js`,
  `captcha` of `SECURITY_KEYS` with `CAPTCHA_DECORATOR`, `assertCaptcha()` and the captcha of `assertBodyKey()` in
  `src/core/schema/route.js`, `documentCaptcha()` of `src/plugins/200.swagger.js`, `CAPTCHA_ERROR`, `X_CAPTCHA_TOKEN`,
  the `captcha` of the phone code route, `tests/helper/captcha.js` and the tests that name them.
- **The idempotency key** guards only routes with `security.idempotency`; any other ignores the header. Gone:
  `src/plugins/143.idempotency.js`, `src/core/idempotency/`, `src/config/idempotency.js`, `idempotency` of
  `SECURITY_KEYS` with `IDEMPOTENCY_DECORATOR` and `assertIdempotency()` in `src/core/schema/route.js`,
  `documentIdempotency()` of `src/plugins/200.swagger.js`, `addErrorCodes()` of `src/core/schema/create-schema.js`,
  `isClientErrorStatus()` of `src/core/http/index.js`, `REQUEST_IN_PROGRESS`, `IDEMPOTENCY_KEY_REUSED`,
  `IDEMPOTENCY_KEY`, the `idempotency` of `POST /api/v1/groups`, the idempotency keys in the eviction advice of
  `src/core/health/index.js`, `tests/helper/idempotency.js` and the tests that name them.
- **The sign-in of native apps** is off while `APP_NATIVE_REDIRECT_URIS` is empty: `/api/v1/auth/token` and
  `/token/refresh` are `404`. Gone: `native` of `src/config/oauth.js` with `assertNative()`, `CODE_VERIFIER_*` and
  `toCodeChallenge()` beyond the provider's own use in `src/core/auth/oauth/provider.js`, the native mode of
  `src/core/auth/oauth/flow.js`, `src/core/auth/sign-in-code.js`, `signInForNativeApp()` of `account.js`, `postToken`,
  `postTokenRefresh` and their schemas, `TOKEN` of `AUTH_ROUTE`, `readBodyRefreshLimitKey()`, `refreshTokenMaxLength`,
  `isNativeRedirectUri()` with its env format, the job `sign_in_code.cleanup` and the tests that name them; a migration
  drops `sign_in_codes`.
- **API keys** reach only routes with `security.apiKey`. Gone: `src/core/auth/api-key.js`, `src/config/api-key.js`,
  `src/routes/v1/api-keys/`, `src/schemas/entity/api-key.js`, `apiKey` of `SECURITY_KEYS` with `assertApiKey()`, the
  opt-ins of the groups and users routes, the hook choice of `src/plugins/130.auth.js`, `apiKeyAuth` of
  `src/plugins/200.swagger.js`, the key of `readLimitKey()` and `readLimitTier()`, `ceiling` of `assertActorHolds()`
  with the `request` the groups and users services pass it, `revokeUserApiKeys()` in `blockUser()`, `API_KEY_LIMIT`, the
  `api_key.*` audit actions, the template `user.api_key_created` with `links.apiKeys`, and the tests that name them; a
  migration drops `api_key_scopes`, `api_keys` and `audit_logs.api_key_id`.
- **The live stream** of the inbox costs one Redis publish per inbox notification until a page opens it. The WebSocket
  kit, which uses its hub, goes first. Gone: `src/plugins/220.realtime.js`, `src/core/realtime/`,
  `src/config/realtime.js`, `src/enums/realtime-event.js`, `src/utils/sse.js`, `createEndGate()` of
  `src/utils/async.js`, `realtime` of the context, the `stream` preset, the wake in `notify()`,
  `listenToRevokedSessions()` with the listeners it fills and `tellListeners()`, and `isSessionKnownRevoked()` of
  `src/core/auth/registry.js` with `assertSessionNotRevoked()` of `src/core/auth/authenticate.js`, `notificationFeed`
  with the four reads under it, `GET /api/v1/notifications/stream`, `LAST_EVENT_ID`, `X_ACCEL_BUFFERING`,
  `ACCEL_BUFFERING_OFF`, `EVENT_STREAM`, `NO_STORE_NO_TRANSFORM`, `tests/helper/sse.js` and the tests that name them.
- **The WebSocket kit** serves only routes with `websocket: true`, and the core has none. Gone:
  `src/plugins/015.websocket.js`, `socket.js` and `socket-definition.js` of `src/core/realtime/`, `src/enums/socket.js`,
  `socket` of `src/config/realtime.js` with its check in `settings.js`, the members of the hub (`join()`, the exported
  `assertRoom()`), `SOCKET_DECORATOR`, `SOCKET_HANDLER` and `assertSocketRoute()` with the other `websocket` cases of
  `src/core/schema/route.js`, `isWebSocketUpgrade()` with its condition in `src/plugins/110.origin-check.js`,
  `SEC_WEBSOCKET_PROTOCOL`, `@fastify/websocket`, `tests/helper/websocket.js` and the tests that name them.
- **The email confirmation** is off with the email channel: its routes are `404`. Gone: `EMAIL` of `CONTACT_TYPE` with
  its record in `CONTACT_TYPES`, the email code routes of `src/routes/v1/users/` with `sendEmailCode`, `readEmailCode`
  and `confirmEmail` of the users service, the templates `user.verify_email` and `user.email_changed`. Once the phone
  confirmation is gone too: `src/core/verification/`, `src/config/verification.js`,
  `src/enums/{contact-type,delivery-state}.js`, the job `verification_code.cleanup` with its settings and
  `assertCodesKept()`, the presets `contactCode` and `contactCheck`, `CODE_INVALID` and `CODE_EXPIRED`; a migration
  drops `verification_codes`.
- **The worker** sends the email, the SMS and the Telegram messages, runs the tasks (the copy of a provider's picture)
  and the jobs; the inbox needs none. Without it: take `worker` out of `docker-compose.yml` and the stop step of
  `.github/workflows/ci.yml`; write no row only a worker takes (email, SMS and Telegram off, no `claims.picture`), or
  it stays `pending`; run
  `npm run job -- --name=<job>` from the scheduler of the host, as `src/config/schedule.js` times them. A run records
  itself in `job_runs`, alerts when it fails, and exits with `1` when it failed, was refused or was stopped.

### The avatar and the files under it

The avatar of `PATCH /api/v1/users/me` is the only file field; the copy of a provider's picture fills it.

1. A migration drops `idx_users_avatar_key` and `avatar_key`; its down file adds them back as `0010_users_avatar_key`
   and `0014_users_avatar_key_index` made them.
2. The code `grep -rl avatar src tests` lists, then `USER_PROVIDER_PICTURE` of `TASK_TYPE` with its entry of
   `TASK_HANDLERS`. The `tasks` table stays.
3. `avatar_key` leaves `STORAGE_KEY_COLUMNS`. `storage.cleanup` fails on an empty list: a file field of your own puts
   its column there in the same change.

With no file field left, the machinery goes too: `src/plugins/180.multipart.js` and `serveUploads()` of
`190.static.js`; `src/core/{upload,image,storage}/` and `src/core/schema/files.js`; the job `storage.cleanup`
(`STORAGE_CLEANUP`, its record and settings, `assertFilesKept()`); `src/config/upload.js`,
`src/enums/{image-profile,file-check,storage-driver}.js` and `STORAGE_KEY_COLUMNS`; `src/utils/sigv4.js`, the
`APP_S3_*` with `isS3Region()` and `isS3Bucket()` of `src/utils/validate.js`; what only S3 calls: `isBinary` of
`fetchUpstream()` in `src/core/http/index.js`, `IF_NONE_MATCH`, `mimeFromExt()`, `decodeXmlEntities()` and `isStrict` of
`encodeUrlComponent()`; `sharp` and `@fastify/multipart`; the `upload` volume, folder and ignores (`docker-compose.yml`,
`Dockerfile`, `.gitignore`, `eslint.config.js`); the `minio` service and volume of `docker-compose.yml` and its step in
`.github/workflows/ci.yml`. This lists what still names them:

```sh
grep -rlE "#(core|config)/(upload|image|storage)|config\.upload|multipart|STORAGE_CLEANUP|PROCESS_UPLOAD_ROOT|storage-driver|sigv4|SigV4|APP_S3|isS3|helper/s3|minio|MinIO|IF_NONE_MATCH|mimeFromExt|decodeXmlEntities" src scripts tests .env.example docker-compose.yml .github
```

## Back up the database

Back up the database and the upload files together, as a pair; Redis holds only what the app rebuilds. Run this on a
host that reaches the database: the starter runs none of it.

- `--defaults-extra-file`, the first option, names a `[client]` file (`host`, `user`, `password`; `chmod 600`): the
  password stays off the list of processes. The account needs `SELECT`, `SHOW VIEW`, `TRIGGER` and `EVENT`.
- `--single-transaction` reads one snapshot without locks; without it the writes of the app wait
  `config.db.lockWaitTimeout` (5 seconds) and fail. Keep dumps away from deploys: an `ALTER TABLE` waits for the dump,
  and every query of its table waits behind it.
- Without `--databases` the dump loads under any name, `_migrations` included. Add `--routines` and `--events` once a
  migration makes one.
- `config.upload.storage.root` (`upload/` of the working directory) is copied right after the dump. A bucket keeps
  its own copies: turn on versioning, with a lifecycle rule that expires old versions, or a deleted file stays.

Each night, from the scheduler of the host:

```sh
set -o pipefail
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
RECIPIENT=age1…  # the public key: the private one stays off this host

mariadb-dump --defaults-extra-file=/etc/app-backup/client.cnf \
    --single-transaction --default-character-set=utf8mb4 app \
  | gzip | age --recipient "$RECIPIENT" \
  | aws s3 cp - "s3://app-backups/db/app-$STAMP.sql.gz.age"

tar -C /srv/app/upload -czf - . | age --recipient "$RECIPIENT" \
  | aws s3 cp - "s3://app-backups/upload/upload-$STAMP.tar.gz.age"
```

Without `pipefail` a dump that fails halfway uploads as a success. The key of the host puts objects and cannot read or
delete them; the bucket keeps versions under a lifecycle rule. A nightly dump loses the writes of the day: keep the
binary log of the server when that is too much.

Once a month, time a restore of the last pair on a server that is not the live one, the pipes reversed
(`age --decrypt --identity <private key>`, then `gunzip | mariadb app_restore` into a new `utf8mb4` database, or
`tar -xzf`). From a checkout of the release of the dump, its `.env` on that server and `APP_DATABASE_NAME=app_restore`:
`npm run migrate:status` shows every migration applied, none changed or unknown; `npm run migrate:verify` passes (its
account creates a database). Compare a few counts with the live one, and find the file of an `avatar_key`. A real
restore is the same with the API and the worker stopped, then `npm run migrate:up` when the release is newer.
