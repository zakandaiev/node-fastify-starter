# Recipes

Steps for the common changes; the reasons are in [GUIDE.md](GUIDE.md), the functions to reuse in
[CORE-API.md](CORE-API.md). Each recipe ends with `npm run lint && npm test`, plus `npm run api:index` after an export
of `src/core` or `src/utils` is added, changed or removed.

## Add a module

`npm run make:module invoices` writes a module of rows each user owns, named by its plural in lower case, words joined
by hyphens: the migration of its table with a `title`, the entity schema, the repository, the service, the routes of
`/api/v1/invoices` (list, read, create, change, delete, each `{ auth: true }`) with their tests, and the table in each
list of step 7. Run it with `--dry-run` first: its first line names the table and the entity, and
`--singular=invoice` gives a singular the rules of English miss; a real run is undone by deleting the files it created
and restoring those it changed. Then `npm run migrate:up` and `npm run lint && npm test`. The steps say what it wrote
and how the module grows, here by `number` and `status`; rows managed for others copy `users` (and its `PATCH /me`), an
insert by a manager `groups`.

### 1. The table

The generator writes `migrations/<version>_invoices.up.sql` and its `.down.sql` (`DROP TABLE invoices;`); for a table
by hand `npm run migrate:make -- --names=invoices` makes the pair empty. The up file holds the table below, after the
[rules of a table](GUIDE.md#68-conventions-of-the-schema), but `number` and `status`, which go in before it is applied;
the code gives the `id` (`uuidv7()`):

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
  UNIQUE KEY uq_invoices_user_number (user_id, number),
  KEY idx_invoices_user (user_id, created_at),
  CONSTRAINT fk_invoices_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Invoices of users';
```

The table goes into `TABLE` of `src/enums/table.js` and into `TABLE_DEPENDENTS` under each table whose delete reaches
it by `CASCADE` or `SET NULL` (`users` here), as the generator puts it; each unique index into `UNIQUE_INDEX` of
`src/enums/unique-index.js`. Run `npm run migrate:up`, then `npm run migrate:verify`: it also reports a constraint the
server had to name.

### 2. The entity schema

`src/schemas/entity/invoice.js` feeds validation, Swagger, filters and sorts. Copy `user.js`: `properties`
(camelCase fields from `#schemas/common/field.js` in the order of the columns, each as long as its column:
`text('Title', { maxLength: 200 })`), `filters` and `sort` for a list (each order ends with `id`), `unique`
(`{ [UNIQUE_INDEX.INVOICES_USER_NUMBER]: 'number' }`: a number the user has already is `422` on `number`), `example`.

### 3. The enums

The values of a `CHECK` list are an enum, as `USER_STATUS` is: `INVOICE_STATUS` in `src/enums/invoice-status.js`, which
the entity schema takes as `enumOf(Object.values(INVOICE_STATUS), 'Status')` and the service writes
(`INVOICE_STATUS.PAID`). Rows managed for others get a scope per action in `src/enums/scope.js` (`invoices:read`,
`invoices:manage`, `invoices:*`), each in `SCOPE_CATALOG`; own rows need none: `{ auth: true }` and
`user_id = :userId` in every statement. A sensitive change gets an audit action (`src/enums/audit-action.js`); a
conflict the client tells apart, an error code with its `ERROR_CATALOG` entry (`src/enums/error-code.js`).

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

- A public function is `async` and checks its arguments first: `assertUuid(id, 'readInvoice({ userId, id })', 'the
  invoice')` of `#utils/id.js` rejects with a `TypeError`. A refusal is an `AppError(ERROR_CODE.…)`.
- A write locks its user first, `lockAccount()` in `withTransaction(fn, SESSION_TRANSACTION)`: a deleted user is `401`
  and a blocked one `403`, where an insert would fail on the foreign key.
- `PATCH`: `buildPatch(input, { allowed })` (a missing key is kept, `null` clears, nothing is `409 NO_CHANGES`). Under
  the lock of the user, lock the row (`SELECT … WHERE id = :id AND user_id = :userId FOR UPDATE`), compare it with
  `diff()` of `#utils/object.js`, and write only what changed, or return the row as it is.
- A change of users, their groups or sessions runs in `withTransaction(fn, SESSION_TRANSACTION)`: users locked first
  (`lockUsers()`, `lockAccount()`, `lockActorAndUser()`), rights judged under that lock by `assertActorHolds()`, not
  by the token, an API key held to its codes by `ceiling: request?.apiKey?.scopes ?? null`.
- `writeAudit({ …, request })` in the same transaction (the `request` gives its IP and API key), its `meta` without
  emails or names; Redis, HTTP and mail in `afterCommit()`.
- A status that ends access is an action that revokes the sessions (`revokeAllSessions()`), not a `PATCH` field.

### 6. The routes

`src/routes/v1/invoices/` serves `/api/v1/invoices`. `index.js` gives each route a schema and a `security`, or the app
does not start: `fastify.post('/', { schema: postInvoiceSchema, security: { auth: true } }, postInvoice)`.
`{ auth: false }` is public; `scopes: ['a', 'b']` takes either, `[['a', 'b']]` both; `apiKey: true` beside `scopes` lets
an [API key](GUIDE.md#910-api-keys) call the route; the handler then passes `request` to the service. `controller.js`
holds each handler with its schema:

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
  `.response(HTTP_STATUS.OK, { data, format: 'array' })`, `reply.list(query.getAll())`. A feed pages by cursor:
  `cursor-pagination.js` for `paginationSchema`, `'cursor'` for `'offset'` and `.paginate(payload, { isCursor: true })`
  ([GUIDE](GUIDE.md#62-createquery)).
- `data` filters what leaves; answer through `reply.ok`, `reply.list`, `reply.created`, `reply.noContent` only.
- `.defaultResponses()` adds no `409`: `.response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.…] })` names yours.
- A row of another user is `404`, as is a path id that is no UUID: `.params(['id'])` checks it, and a path parameter
  it leaves out stops the start. Cookies are set after the commit (`deleteMe`).

### 7. The tests

The generator writes the tests of `tests/unit/routes/`, `tests/integration/routes/` (a database per file from
`createTestDb()`; a race goes through `Promise.all` and `testDb.openKeeper`) and `tests/integration/modules/`, on the
helpers of `tests/helper/`, and a case of `tests/integration/schemas/entity.test.js` that compares the schema with the
table, the columns the API hides (`user_id`) listed apart, as `SESSION_UNTOLD_COLUMNS` is. A name added by hand joins
the lists kept by hand, as the generator puts the table in them:

- `REPOSITORY_MIGRATIONS` and `REPOSITORY_TABLES` of `tests/helper/migration.js`, in file order; each text column in
  `TEXT_COLLATIONS` (`HUMAN` or `MACHINE`) of `tests/integration/migrations.test.js`;
- `tests/unit/enums/table.test.js`; a table a delete of `users` or `groups` reaches, also `USERS_REACH` or
  `GROUPS_REACH` of `tests/integration/core/{cache,db/helper-cache,db/query-cache}.test.js`;
- a new enum, its test in `tests/unit/enums/`; a value of `UNIQUE_INDEX`, `SCOPE`, `AUDIT_ACTION` or `ERROR_CODE`, its
  test there (`unique-index`, `auth`, `error-code`); a scope also `SORTED_CATALOG_CODES` and the codes of the catalog
  test in `tests/integration/routes/groups.test.js`; a `unique` map also `tests/unit/core/schema/unique.test.js`.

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
   `addRoomMessage({ userId, roomId, text })` checks the room the same way, inserts the row and, in `afterCommit()`,
   pushes it to the sockets of the room: `socket.send(ROOM_EVENT.MESSAGE, message)`; `leaveRooms(socket)` drops the
   socket. That reaches one process: with replicas, publish the room id after the commit on a channel of the module,
   and let each process read the new rows and push them, as `wakeStreams()` of `src/core/realtime/bus.js` does for the
   streams.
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
   the upgrade; a body or response schema, or a `:name` of the path its params schema leaves out, stops the start.
5. **The tests** declare the route on the built app before `listen()` and talk to it through `openSocket()` and
   `upgradeRaw()` of `tests/helper/websocket.js`: copy `tests/unit/core/realtime/socket.test.js`, and
   `tests/integration/realtime/socket.test.js` for a handler that writes. Prove an answer cut by its `200`, the push to
   another socket of the room, an error frame for invalid `data`, and `404` for a room the user is not in, on
   `room.join` and on `room.say`.

## Deprecate a route

A route whose request or answer must change keeps its old version until its clients have moved: the new one goes under
`src/routes/v2/`, and the old one tells of its end in every answer by `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and
a `Link` (RFC 8288) of relation `successor-version` (RFC 5829) to its successor. Versions are not inherited
([GUIDE](GUIDE.md#routes)): only the endpoint that changes moves, and `/api/v1` keeps the rest. The routes of sign-in
and of webhooks stay where they are: the refresh cookie, the callbacks a provider holds and the webhook addresses given
to SMS providers and to Telegram name `/api/v1`.

1. **The successor**: `src/routes/v2/invoices/` with `index.js` and `controller.js` of the endpoint that changes, served
   at `/api/v2/invoices`. It calls the same service, imports nothing of `src/routes/v1/` and declares its `security`
   anew: nothing of the old one carries over. A limit of its own (`security.rateLimit`) replaces the tier and counts
   apart from that of the old route; the tier counts calls to both as one only when neither has a limit of its own.
2. **The dates**, in UTC, the sunset no earlier than the deprecation, in `src/config/deprecation.js`, the successor
   under `config.app.apiPrefix`, as `refreshRoute` of `src/config/auth.js` is:

   ```js
   export const ROUTE_DEPRECATIONS = Object.freeze({
     getInvoices: Object.freeze({
       deprecatedAt: '2027-01-01T00:00:00Z',
       sunsetAt: '2027-07-01T00:00:00Z',
       successor: '/v2/invoices',
     }),
   });
   ```

3. **The names** `DEPRECATION: 'deprecation'`, `LINK: 'link'` and `SUNSET: 'sunset'` in `HEADER` of
   `src/enums/header.js`, in its order.
4. **The hook**, one for every old route, in `src/core/response/deprecation.js`, on `parseStrictUtc()` and
   `toUnixSeconds()` of `#utils/date.js` and `isNonEmptyString()` of `#utils/type.js`. Its `TypeError`, or that of
   `parseStrictUtc()` for a date it cannot read, stops the start:

   ```js
   // RFC 9651: a date of a structured field is "@" and its whole seconds.
   const DATE_MARK = '@';
   const SUCCESSOR_RELATION = 'successor-version';

   export function createDeprecationHook({
     deprecatedAt,
     sunsetAt,
     successor,
     apiPrefix,
   } = {}) {
     const deprecation = parseStrictUtc(deprecatedAt);
     const sunset = parseStrictUtc(sunsetAt);

     if (sunset < deprecation || !isNonEmptyString(successor) || !isNonEmptyString(apiPrefix)) {
       throw new TypeError('createDeprecationHook({ deprecatedAt, sunsetAt, successor, apiPrefix }) requires a sunset no earlier than the deprecation, the path of the successor and the prefix of the API');
     }

     const headers = Object.freeze({
       [HEADER.DEPRECATION]: `${DATE_MARK}${toUnixSeconds(deprecation)}`,
       [HEADER.SUNSET]: sunset.toUTCString(),
       [HEADER.LINK]: `<${apiPrefix}${successor}>; rel="${SUCCESSOR_RELATION}"`,
     });

     return async function markDeprecated(request, reply, payload) {
       reply.headers(headers);

       return payload;
     };
   }
   ```

   `Sunset` is an HTTP date. The link is the same for every call: one built from `request.params` would echo what a
   refused request sent, so a route with params names a successor without them, such as its list.
5. **The old route** takes the hook as `onSend`, and `deprecated: true` joins the one `.meta()` of its schema (a second
   `.meta()` throws), which the docs show:

   ```js
   const { apiPrefix } = fastify.config.app;

   fastify.get('/', {
     schema: getInvoicesSchema,
     security: { auth: true },
     onSend: createDeprecationHook({ ...ROUTE_DEPRECATIONS.getInvoices, apiPrefix }),
   }, getInvoices);
   ```

   On that route alone: `fastify.addHook()` would also mark the routes of the folder that have no successor. `onSend`
   reaches every answer Fastify sends for the route. An `onRequest` of the route runs behind the global `onRequest`
   hooks and misses their refusals: those of the pressure guard, of a closing server and of the origin check.
6. **The clients**: [FRONTEND.md](FRONTEND.md) names the old route, its successor and the sunset. A page of the same
   origin and an app read the headers as they come, a page of another origin once `EXPOSED_HEADERS` of
   `src/plugins/060.cors.js` and of `tests/unit/plugins/cors.test.js` list them, with the title of the test that names
   what a page may read. The request lines give the path of each call, not its user: to see who still calls, the hook
   may log `request.user?.id`.
7. **The tests**:
   - `tests/unit/core/response/deprecation.test.js`: the hook gives `@1798761600`, `Thu, 01 Jul 2027 00:00:00 GMT` and
     `</api/v2/invoices>; rel="successor-version"` for the entry above and the prefix `/api`, refuses a date that ends
     in neither `Z` nor `+00:00` and a sunset before the deprecation, and returns the payload it gets: call it from the
     `onSend` of a test route and keep what it returns, since Fastify keeps the payload of a hook that returns nothing;
   - `tests/unit/routes/invoices.test.js`: the old route carries the three headers on its `401` and on that of its
     `HEAD`, the successor none, and `readDocumentedOperations(t, '/api/v1/invoices')` of `tests/helper/guard.js` gives
     the old route `deprecated: true`. The test declares the routes of the old folder under `MOVED_PREFIX`,
     `/api/v2/invoices`, which the successor takes now (`Method 'GET' already declared`): move it to `/api/v0/invoices`;
   - `tests/integration/routes/invoices.test.js`: the same on a `200` and on that of its `HEAD`;
   - the successor as any route: its method, path and `security` by `listDeclaredRoutes()`, its `401`, its `403` if it
     has `scopes`, and its `200`; the names join `tests/unit/enums/header.test.js`.
8. **After the sunset**, in a release: the old route goes with its handler, schema, tests, entry and line of
   FRONTEND.md, and its path answers `404`. A test of another feature that calls it moves to the successor and expects
   what the successor answers: search `tests/` for the path and for the constants and helpers that build its request,
   then run each file that uses them, as a spelling such as `%67roups` for `groups` shows only by its failure. A
   constant the other routes of the folder share stays. A test of the spec that lists the operations of the old path
   changes. The last entry takes the file, the hook with its test, and the names out of `HEADER`,
   `tests/unit/enums/header.test.js`, `EXPOSED_HEADERS` and `tests/unit/plugins/cors.test.js`: lint does not see a name
   that is gone, and each answer would expose an empty one.

## Add a notification type

A notification is a row of `notifications` per channel: `web` is the inbox, `email`, `sms`, `telegram` and `push` go
through the worker ([GUIDE](GUIDE.md#15-notifications-the-outbox-and-the-worker)). Copy `user.welcome`.

1. **The name**: `INVOICE_PAID: 'invoice.paid'` in `src/enums/notification-type.js`.
2. **The template** `src/core/notification/templates/invoice-paid.js`, listed in `NOTIFICATION_TEMPLATES`, exports by
   default `{ example, web, email }`. `web(payload, locale, { timeZone })` gives `{ title, body, url }` (no `web`, no
   inbox entry); `email(payload, locale, { timeZone })` gives `composeEmail(title, blocks, { locale })`, or `null` to
   cancel the row; `sms(payload, locale, { timeZone })` gives `{ text }` of at most 70 characters, one segment in any
   language (`composeSms()` of `src/core/notification/sms.js` cuts the app name to fit); `telegram(payload, locale,
   { timeZone })` gives `composeTelegram(title, paragraphs, { url })` of `src/core/notification/telegram.js`, at most
   4,096 characters; `push(payload, locale, { timeZone })` gives `{ title, body, url }`, its JSON within 2,048 bytes;
   FCM and APNs read it and a lock screen shows it, so it names no contact and no text a user typed: the security
   notices pass `web` their payload without such fields (`omit()`). Texts for each `LOCALE`,
   moments through `formatDateTime()`. Rows render at each send and read: a field an older payload lacks gives a
   neutral text, never a throw. `isAddressable: true` lets it go to an address of its own (`to: { userId, email }`,
   `{ userId, phone }` or `{ userId, telegramChatId }`), as a code does; `isMutable: true` lets a user's switches silence it, never a security notice
   or a code; `payload.expiresAt` cancels a row not sent by then.
3. **The event** calls `notify()` inside its `withTransaction()`; `payload.secret` reaches the send alone:

   ```js
   const PAID_KEY_PREFIX = 'invoice-paid:';

   await notify({
     to: { userId },
     type: NOTIFICATION_TYPE.INVOICE_PAID,
     payload: { number, amount, secret: { downloadToken } },
     channels: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
     dedupKey: `${PAID_KEY_PREFIX}${invoiceId}`,
   });
   ```

   Deploy the worker that knows a type before the API that writes it: until then its rows wait, and
   `outbox.stuck_check` reports them.
4. **The tests**: `tests/unit/core/notification/render.test.js` renders each locale, the example and an empty payload
   (a type without `web`, or with a `null` email, needs a case of its own); the type joins
   `tests/unit/enums/notification.test.js`, and with `isMutable: true` the silenced types of
   `tests/unit/core/notification/recipient.test.js`; the event writes its rows, none when it fails (`account.test.js`).
   Dev mode shows the email at `GET /api/v1/dev/notifications/invoice.paid/email?locale=uk`.

## Add a language

The server writes the notifications in the language of each user: the inbox and its stream at each read, email, SMS,
Telegram and push at each send ([GUIDE](GUIDE.md#15-notifications-the-outbox-and-the-worker)). The language is
`users.locale`, which only `PATCH /api/v1/users/me` sets. Without it email, SMS, Telegram and push take `payload.locale`
of the row, when its event names one, then `defaultLocale` of `src/config/notification.js` (English), which the inbox
takes at once: a new account has no language, and its welcome goes in `defaultLocale`. Errors keep an English `message`
for developers: a client shows its own text by `code`. Copy `uk`; the sample adds Polish.

1. **The name**: `PL: 'pl'` at the end of `LOCALE` of `src/enums/locale.js`, the value in upper case as the name; the
   lists of the tests follow that order. The value is the primary subtag of a language `Intl` knows
   (`Intl.DateTimeFormat.supportedLocalesOf(['pl'])`), never a country code (`ua`, `cz`): `pl-PL` and the
   `language_code` of a Telegram resolve to it, one value serves every region (`pt-BR` and `pt-PT` are `pt`), and a
   language written in two scripts (`zh-Hans`, `zh-Hant`) gets one of them. From then on the API and its docs take
   `"locale": "pl"`, the dev previews `?locale=pl`; the column needs no migration. A language is no country, and the
   sample sends SMS to no new one: Polish numbers would also take `48` in `callingCodes` of
   `src/config/notification.js`, its test and [GUIDE](GUIDE.md#sms-providers-and-failover), and a provider that reaches
   them, as Kyivstar texts `380` alone.
2. **The texts**: `[LOCALE.PL]` beside `[LOCALE.UK]` in `TEXTS` of each template of `src/core/notification/templates/`,
   with the same keys and functions, each function of a field of the payload with a neutral text of its own for
   `null`, a field an older payload lacks; in `FOOTERS` of `src/core/notification/email.js`; in `REPLY_TEXTS` of
   `src/modules/users/telegram.service.js`, both replies of the bot (`REPLY.OPEN_LINK` and `REPLY.TAKEN`), which follow
   the language of the sender's Telegram. A language missing there throws at each render: a row of the worker fails
   after its attempts, the inbox of its user answers `500`, and the webhook of the bot `5xx`. A key missing in it
   throws, or leaves an empty paragraph, label or button that no test notices: keep every key of `uk`.
   - Dates and counts come from `Intl` through `formatDateTime()` and `formatMinutes()`, with the months, plural forms
     and zone names of the language (`28 listopada 2026 11:15 CET`, `1 minuta`, `5 minut`). A count comes in the
     nominative case: put it after a colon or a dash (`Czas ważności kodu: 5 minut.`).
   - The SMS of `user.verify_phone` opens with the code and fits 70 characters with the line `@<host> #<code>`, by which
     a phone fills the code in. The line stays while the words with the code, the app name left out, and the host take
     at most 51 characters, the name cut to 8: up to 43 beside `app.test` of the tests (`dev.test.js`). English takes
     38, Ukrainian 41.
   - A right-to-left language also needs `dir` on the `<html>` of `wrapEmailHtml()` and on its outer table, as some
     webmail drops the `<html>` (`new Intl.Locale(resolveLocale(locale)).getTextInfo().direction`), and the padding of
     the labels of its facts on the other side; `email.test.js` and `render.test.js` match `<html lang="…">` whole.
3. **The tests**: `render.test.js`, `email.test.js`, `dev.test.js` and `tests/unit/schemas/entity.test.js` take every
   value of `LOCALE` themselves, `tests/unit/enums/notification.test.js` checks that `Intl` knows it, and
   `tests/integration/routes/users-telegram.test.js` sends in each the bare `/start` and that of a chat of another
   account, the only check of `REPLY_TEXTS` (it needs MariaDB and Redis). By hand, or the suite fails: `LOCALE` in
   `tests/unit/enums/notification.test.js`, `FOOTERS` of `tests/unit/core/notification/email.test.js`, the `422` list
   of `tests/unit/routes/users.test.js` (`['en', 'uk', 'pl', null]`), the refusal of
   `tests/integration/modules/users.test.js` (`one of en, uk, pl`), `readOpenLinkReply()` and `readTakenReply()` of
   `users-telegram.test.js`. By hand, as no loop checks them: the Polish forms beside the Ukrainian ones in
   `tests/unit/core/notification/locale.test.js`, and in `render.test.js` the SMS (a host of 51 characters less the
   words keeps the line beside a name cut to 8, one more drops it), the expiry and `Czas:` beside `Час:` in the labels
   of a moment it leaves out. The tests use `de` and `de-DE` as a language no template knows: before German, swap them
   for another.
4. **The docs**: the languages of [GUIDE](GUIDE.md#15-notifications-the-outbox-and-the-worker) and the `locale` of
   [FRONTEND](FRONTEND.md#profile-and-users). Read the texts in dev mode: every channel of a type at
   `GET /api/v1/dev/notifications/<type>?locale=pl`, the SMS at `user.verify_phone`, an email as its page at
   `GET /api/v1/dev/notifications/user.verify_email/email?locale=pl`. The replies of the bot have no preview:
   `users-telegram.test.js` shows them.

## Add a background task

A task is one-off work an event leaves to the worker: a row of `tasks` written in the event's transaction, claimed,
leased and retried as a notification is ([GUIDE](GUIDE.md#the-worker)); every type shares that queue, with no queue
service beside it. Copy `user.provider_picture` (`runPictureTask()` of `src/core/auth/picture.js`). The sample sends a
paid invoice of the `invoices` module of [Add a module](#add-a-module) to an accounting service and keeps the id it
gives back.

1. **The name**: `INVOICE_EXPORT: 'invoice.export'` in `src/enums/task-type.js`, the type in upper case with `_` for
   `.` as the name, at most 64 characters.
2. **The column** of the result comes by a migration (`npm run migrate:make -- --names=invoices_accounting_id`):
   `ALTER TABLE invoices ADD COLUMN accounting_id VARCHAR(64) NULL AFTER status;`, and
   `ALTER TABLE invoices DROP COLUMN accounting_id;` in its down file. The migration joins `REPOSITORY_MIGRATIONS`, the
   column `TEXT_COLLATIONS` (`MACHINE`), and the field the entity schema or the columns the API hides, as in
   [Add a module](#7-the-tests).
3. **The event**, such as the service that marks an invoice paid, writes the task inside its `withTransaction()`: a
   rollback leaves none, a key already taken gives `null`.

   ```js
   const EXPORT_KEY_PREFIX = 'invoice-export:';

   await enqueueTask({
     type: TASK_TYPE.INVOICE_EXPORT,
     userId,
     payload: { invoiceId },
     dedupKey: `${EXPORT_KEY_PREFIX}${invoiceId}`,
   });
   ```

   The payload is a plain JSON object of ids: the handler reads the rest when it runs. `secret` (erased once the task
   ends) and `cancelReason` are fields of the core. The key is unique across every type and stays taken until
   `task.cleanup` deletes the row, 30 days after it ends: each type gets a prefix of its own, as `PICTURE_KEY_PREFIX`
   of `src/core/auth/account.js`. A task of a user goes with the user; `userId: null` for one of nobody.
4. **The handler**, in the service, takes the payload and the row of its task. Of the repository,
   `findInvoiceToExport(id)` reads `number`, `title` and `accountingId` without `.cache()`, as a worker never reads a
   cached table, and `lockInvoice(id)` reads `accountingId` `FOR UPDATE`, each `null` for a gone invoice;
   `setAccountingId(id, accountingId)` writes it by `updateReturning()`. `OUTBOX_OUTCOME` comes from
   `#core/outbox/drain.js`, `enqueueTask()` and `isTaskClaimed()` from `#core/task/index.js`, `fetchJson()`,
   `findUpstreamError()` and `UpstreamError` from `#core/http/index.js`.

   ```js
   const ACCOUNTING_SERVICE = 'accounting';
   const BEARER_SCHEME = 'Bearer';

   // Why an export is cancelled: the task keeps it as its last error.
   const REASON = Object.freeze({
     ACCOUNTING_OFF: 'accounting-off',
     INVOICE_GONE: 'invoice-gone',
     TAKEN: 'taken',
   });

   // The failure itself, as copyProviderPicture() throws it: the AppError of a fetch, meant for a route, names every
   // failure "Upstream error", and the alert of the last attempt is deduped by that text.
   async function sendInvoice(accounting, invoice, task) {
     try {
       return await fetchJson(accounting.url, {
         service: ACCOUNTING_SERVICE,
         method: HTTP_METHOD.POST,
         headers: { [HEADER.AUTHORIZATION]: `${BEARER_SCHEME} ${accounting.token}`, [HEADER.IDEMPOTENCY_KEY]: task.id },
         json: { number: invoice.number, title: invoice.title },
         timeout: accounting.timeout,
         secrets: [accounting.token],
       });
     } catch (error) {
       throw findUpstreamError(error) ?? error;
     }
   }

   function landExport(invoiceId, accountingId, task) {
     return withTransaction(async () => {
       const locked = await lockInvoice(invoiceId);

       if (locked === null) {
         return { status: OUTBOX_OUTCOME.CANCELLED, reason: REASON.INVOICE_GONE };
       }

       if (locked.accountingId !== null || !(await isTaskClaimed(task))) {
         return { status: OUTBOX_OUTCOME.CANCELLED, reason: REASON.TAKEN };
       }

       await setAccountingId(invoiceId, accountingId);

       return { status: OUTBOX_OUTCOME.SUCCESS };
     });
   }

   export async function runInvoiceExportTask({ invoiceId }, task) {
     const { accounting } = getContext().config.invoices;
     const invoice = accounting && await findInvoiceToExport(invoiceId);

     if (!invoice) {
       return { status: OUTBOX_OUTCOME.CANCELLED, reason: accounting ? REASON.INVOICE_GONE : REASON.ACCOUNTING_OFF };
     }

     // An attempt before this one landed it, and its worker died before the outcome was written.
     if (invoice.accountingId !== null) {
       return { status: OUTBOX_OUTCOME.SUCCESS };
     }

     const exported = await sendInvoice(accounting, invoice, task);

     if (!isNonEmptyString(exported?.id)) {
       throw new UpstreamError(UPSTREAM_FAILURE.INVALID_ANSWER, { service: ACCOUNTING_SERVICE });
     }

     return landExport(invoiceId, exported.id, task);
   }
   ```

   - It resolves with an outcome of `OUTBOX_OUTCOME`: `SUCCESS`; `CANCELLED` with a reason, kept as the last error,
     without an alert; a throw is retried after `1m`, `5m`, `15m`, `1h` and `6h`, and the sixth attempt fails the row
     with the alert `Task failed`. Cancel only what nobody has to act on, as `runPictureTask()` cancels a picture its
     provider refuses. A refusal a person must fix, such as a wrong token or an invoice the service will not take,
     throws as a failure a later attempt may pass does: its alert carries the status and the body of the refusal. A
     failed task keeps its key until `task.cleanup`: once its cause is fixed, set its rows back by hand,
     `status = 'pending'`, `attempts = 0` and `next_attempt_at = CURRENT_TIMESTAMP(3)`, or the watch of stuck rows
     counts their wait from the failure; the `secret` of a payload went with the failure.
   - The alert is deduped by the type of the task and the type, code and text of the error for
     `config.alert.dedupeTtl` (1 h): an error whose text names the row resolves
     `{ status: OUTBOX_OUTCOME.RETRY, error, cause }` instead, `cause` a text without the values of the row.
   - An attempt may run twice: its lease ends, or its worker dies before the outcome is written. An outside call is
     keyed by `task.id`, which every attempt shares; the result lands under the lock of its row while
     `isTaskClaimed(task)`, and an attempt that finds it landed ends at once.
   - It runs in the context of the worker, outside a transaction, without a signal. The slow part (a call, a render, a
     file) comes before the transaction, which ends at `config.db.transactionTimeout` (30 s).
5. **The time of an attempt** stays below what the lease leaves the last row of a claim,
   `readLastRowLeaseMs(convertStringToMs(config.worker.lease))` of `#core/outbox/drain.js` (5 of the 10 minutes): past
   it another worker does the task again. A stop waits `config.worker.stopTimeout` (40 s), then closes the database
   under it. Meanwhile the notifications of its process wait, the codes of a sign-in among them, and work for the CPU
   blocks the health probe. Longer work goes in steps: each lands its part and enqueues the next in one transaction,
   under the lock of its row while `isTaskClaimed(task)`, with a cursor in the payload and a key of its own
   (`${EXPORT_KEY_PREFIX}${batchId}:${cursor}`).
6. **The settings**: `APP_ACCOUNTING_URL: WEB_URL` and `APP_ACCOUNTING_TOKEN` in `ENV_SCHEMA` of `src/config/env.js`,
   each in `dependencies` of the other, the token with a format of its own in `FORMATS` (a bearer token of RFC 6750:
   `/^[A-Za-z0-9._~+/-]+=*$/`), both empty in `.env.example`. `createInvoicesConfig(env)` of `src/config/invoices.js`
   gives `{ accounting }`, frozen to its leaves as every section is: `{ url, token, timeout: '10s' }`, or `null`
   without the variables. It joins `createConfig()` of `src/config/index.js` as `invoices`, and its timeout stays below
   the time of an attempt.
7. **The record and the worker**: the core imports no module, so `src/worker.js` merges the handlers of the module with
   `TASK_HANDLERS` of `#core/task/drain.js`; it refuses to start while a type of `TASK_TYPE` has no handler.

   ```js
   // src/modules/invoices/invoices.service.js
   export const INVOICE_TASK_HANDLERS = Object.freeze({
     [TASK_TYPE.INVOICE_EXPORT]: runInvoiceExportTask,
   });

   // src/worker.js: the check in place of assertWorkerConfig(config), the start in start()
   const taskHandlers = Object.freeze({ ...TASK_HANDLERS, ...INVOICE_TASK_HANDLERS });

   assertWorkerConfig(config, { taskHandlers });
   state.worker = startWorker(context, { taskHandlers });
   ```

   Deploy the worker that knows a type before the API that writes it: until then its rows wait, and
   `outbox.stuck_check` reports them.
8. **A cancel** runs in the transaction of the change that leaves a task nothing to do, after that change locks the row
   the handler locks (`invoices`, `FOR UPDATE`): `cancelUserTasks({ userId, type, reason })` of `#core/task/index.js`
   for every task of a type of a user, `cancelOutboxRow(OUTBOX_QUEUE.TASKS, { dedupKey, reason })` of
   `#core/outbox/index.js` (`OUTBOX_QUEUE` of `#core/outbox/queue.js`) for one by its key, as the export of one invoice
   is, and the only way for a task of nobody. A pending task ends `cancelled` at once. An attempt under way is not
   stopped: after `cancelUserTasks()` its `isTaskClaimed(task)` is false and it lands nothing; after `cancelOutboxRow()`
   it keeps its claim, so only its own check of the row stops it, here a deleted invoice, and an attempt after a
   failure ends `cancelled` without running.
9. **The tests**, in `tests/integration/modules/invoices.test.js`: the event writes its task, none after a rollback and
   `null` for a repeat. The upstream is `createAlertReceiver(t, respond)` of `tests/helper/alert.js`, `respond`
   answering the path of the service; it takes the alert too, read apart by
   `receiver.findRequests(receiver.paths.webhook)`. The drain runs in `run()` of a pool with the settings on, not in
   `testDb.run()`, whose settings have the service off. A pool without Redis dedupes its alerts in the memory of the
   process for `dedupeTtl` (1 h): `SHORT_DEDUPE`, `'0.001s'` as in the drain tests of the notifications, lets a second
   failure of the same text in the file alert too.

   ```js
   const receiver = await createAlertReceiver(t, answerAccounting);
   const { run } = testDb.open({
     env: {
       APP_ACCOUNTING_URL: `${receiver.url}${ACCOUNTING_PATH}`,
       APP_ACCOUNTING_TOKEN: TOKEN,
       ...receiver.env.webhook,
     },
     alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
   }, t);

   await run(() => createTaskDrain({ handlers: INVOICE_TASK_HANDLERS }).drain());
   ```

   Prove: done, with the token and `task.id` as `Idempotency-Key`; done without a call once the export has landed;
   cancelled with the settings off; `pending` after a `503` and after an answer without an id, with its error and one
   attempt; `failed` with one `Task failed` at the last attempt, its `attempts` set to one below
   `config.worker.maxAttempts` first; nothing written once its claim is lost (`claimRows()` of `#core/outbox/index.js`,
   then the handler with another `claimToken`). The settings get `tests/unit/config/invoices.test.js`, and
   `tests/unit/config/env.test.js` the format of the token and the pair. From the new type on, the `TASK_HANDLERS` test
   of `tests/unit/core/task.test.js` names the types of the core alone and gives `assertTaskHandlers()` the merged map,
   the type joins `tests/unit/enums/notification.test.js`, `launch()` of `tests/integration/core/worker.test.js` gives
   `startWorker()` the merged map when a test gives none, and `tests/unit/core/worker.test.js` sees the map of the core
   alone, its default, refused.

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
       requires: Object.freeze(['batchSize', 'maxBatches']),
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
4. **The tests**: the batch touches only its rows, within `limit` (`session-cleanup.test.js`);
   `tests/unit/core/scheduler/jobs.test.js` builds the merged map as the entrypoints do, checks it in its first test
   and gives it to `assertScheduleConfig()` in its last; the job joins `HANDLERS` of
   `tests/unit/core/scheduler/index.test.js`, `tests/unit/enums/job.test.js` and `tests/unit/config/schedule.test.js`.
   `npm run job -- --name=invoice.reminder` runs it once.

## Add an OIDC provider

A provider is a record of `PROVIDERS` in `src/config/oauth.js`, and must give the authorization code flow with PKCE
(`S256`), or the nonce, and an `id_token` from its token endpoint. Copy `google` or `telegram`; `apple` shows the
optional keys.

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
   - Optional, as `apple` sets them: `isPkceSupported: false` binds the code by the nonce; `isOpenidOmitted: true`, a
     scope without `openid` for a provider that gives the `id_token` anyway; `responseMode: RESPONSE_MODE.FORM_POST`
     with `formName` (the field of the form and the paths of the names in its JSON); `clientSecretJwt` (`{ audience, ttl }`,
     with `_TEAM_ID`, `_KEY_ID` and `_PRIVATE_KEY` in place of `_CLIENT_SECRET`); `revocationUrl` revokes the refresh
     token of each client when the user is deleted.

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
- **Sign in with Apple** is off while `APP_OAUTH_APPLE_*` is empty: its routes are `404`, the apps' sign-in too. Gone:
  the record `apple` and `appleNative` of `src/config/oauth.js`, `assertAppleNative()` and `exchangeAppCode()` of
  `src/core/auth/oauth/provider.js`, `src/core/auth/apple.js`, the route of `src/routes/v1/auth/` with
  `APPLE_NATIVE_PATH`, `postAppleNative` and its schema, `--apple` of `scripts/keygen.js`, and the tests that name them.
  The keys a record may set stay for another provider. While `provider_tokens` holds a token of `apple` or a task
  `provider.token_revoke` of it waits, keep the record with `_TEAM_ID`, `_KEY_ID` and `_PRIVATE_KEY`: the worker finds
  it by its id, and the key alone revokes; without `_CLIENT_ID` its web sign-in is off.
- **The Telegram Mini App sign-in** is off while `config.oauth.miniApp` is `null` or `APP_TELEGRAM_BOT_*` is empty:
  its route is `404`. Gone: `miniApp` of `src/config/oauth.js` with `assertMiniApp()` of
  `src/core/auth/oauth/provider.js`, `initDataMaxLength` of `SCHEMA_LIMITS`, `src/core/auth/mini-app.js` (the picture
  task goes back to `findEnabledProvider()`), `src/core/telegram/init-data.js`, the route of `src/routes/v1/auth/` with
  `MINI_APP_PATH`, `postMiniApp` and its schema, `readMiniAppLimitKey()`, the Mini App of the start lines,
  `signInitData()` of `tests/helper/telegram.js` and the tests that name them. `bodyKey` of `security.rateLimit` stays,
  and `parseFormText()` for `#core/schema/form.js`.
- **Email notifications** are off while `APP_SMTP_*` is empty: web, SMS, Telegram and push rows only. Gone: `channels/email.js` and
  `email.js` of `src/core/notification/`, the `email` of each template, `EMAIL` of `NOTIFICATION_CHANNEL` and what
  names it (`NOTIFICATION_CHANNELS`, `MESSAGE_FIELDS`, `ACCOUNT_CHANNELS`, your `notify()` calls), the email previews of
  `src/routes/v1/dev/`, `email` of `src/config/notification.js`, `nodemailer`, and the tests
  `grep -rliE "smtp|NOTIFICATION_CHANNEL\.EMAIL" tests` lists; `channelTimeout` with its check in `assertWorkerConfig()`
  only once SMS, Telegram and push are gone too. `channels/failure.js` stays: the drain reads it. The email confirmation
  goes first, and a migration drops `users.email_undeliverable_at` and `is_email_muted`, with the template
  `user.email_undeliverable`, the link `email` of the config and `isEmailMuted`.
- **SMS** are off while no `APP_SMS_*` provider is set: the phone code routes are `404`, `DELETE /api/v1/users/me/phone`
  stays. A provider goes with its record, its settings and its id in `failover`. All of SMS goes with
  `src/core/notification/{sms,report}.js`, `channels/sms.js`, `providers/`, `src/routes/v1/webhooks/`, `RAW_BODY` and
  `isRawKept` of `src/core/schema/form.js`, `SMS` of `NOTIFICATION_CHANNEL` and what names it,
  `src/enums/notification-provider.js`, `src/core/http/access-token.js`, the template `user.verify_phone`, `PHONE` of
  `CONTACT_TYPE`, the phone functions of the users service and their routes, `sms`, `tokenRefreshMargin` and
  `defaultTokenLife` of the config, `typeDailyLimits`, `isSmsMuted`; a migration drops `users.phone`,
  `phone_verified_at` and `is_sms_muted`, and the four delivery columns of `notifications` once Telegram is gone too.
  While Telegram is there, `providers/` without `twilio.js` and `kyivstar.js`, `src/enums/notification-provider.js` and
  `src/routes/v1/webhooks/` stay, rid of the SMS providers and their form parser: the outbox records each Telegram send
  in `provider` and `provider_message_id`. While push is there, `providers/` without them,
  `src/enums/notification-provider.js`, `src/core/http/access-token.js`, `tokenRefreshMargin` and `defaultTokenLife`
  stay.
- **Telegram** is off while `APP_TELEGRAM_BOT_*` is empty: the link route, the webhook and the Mini App sign-in are
  `404`, `DELETE /api/v1/users/me/telegram` stays. The Mini App sign-in goes first. Gone:
  `src/core/notification/telegram.js`, `channels/telegram.js` and `providers/telegram.js`, the `telegram` of each
  template with `user.telegram_linked`, `user.telegram_unlinked` and `user.telegram_undeliverable`, `TELEGRAM` of
  `NOTIFICATION_CHANNEL` and `NOTIFICATION_PROVIDER` and what names it, `src/modules/users/telegram.service.js` with its
  routes and the webhook's, `scripts/telegram-webhook.js` with `telegram:webhook` of `package.json` and README,
  `telegram` and the link `telegram` of `src/config/notification.js`, `isTelegramMuted`; a migration drops the
  `telegram_*` columns and `is_telegram_muted` of `users`. `src/core/telegram/bot-api.js` stays while the alert channel
  uses it.
- **Push** is off while `APP_PUSH_*` is empty: no push rows, and its routes but `DELETE /api/v1/notifications/push` are
  `404`. A provider goes with its record, its settings and its routes. All of push goes with
  `channels/{push,fan-out}.js`, `providers/{fcm,web-push,push}.js` and `push-subscription.js` of
  `src/core/notification/`, `src/utils/web-push.js`, `PUSH` of `NOTIFICATION_CHANNEL`, `FCM` and `WEBPUSH` of
  `NOTIFICATION_PROVIDER` and what names them (`FAN_OUT_CHANNELS`, `MESSAGE_FIELDS`, `ACCOUNT_CHANNELS`), the `push` of
  each template, the push routes of `src/routes/v1/notifications/` with their service functions and the push preview of
  `src/routes/v1/dev/`, `push` of `src/config/notification.js`, `APP_PUSH_*` with their formats and the `--fcm` and
  `--vapid` of keygen, `PUSH_KEY_MISMATCH`, the formats `web-push-key` and `web-push-auth`, the job
  `push_subscription.cleanup`, `isPushMuted`, `tests/helper/push.js` and the tests that name them; a migration drops
  `push_subscriptions` and `users.is_push_muted`. Once SMS is gone too: `providers/token.js`,
  `src/core/http/access-token.js`, `tokenRefreshMargin` and `defaultTokenLife`, and `providers/` with
  `src/enums/notification-provider.js` once Telegram is gone as well.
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
- **The sign-in of native apps** is off while `APP_NATIVE_REDIRECT_URIS` is empty: `/api/v1/auth/token` is `404`,
  and `/token/refresh` too unless `APP_OAUTH_APPLE_BUNDLE_IDS` lists an app, whose sign-in keeps `postTokenRefresh`
  with its schema, `TOKEN` of `AUTH_ROUTE`, `readBodyRefreshLimitKey()` and `refreshTokenMaxLength`. Gone: `native` of `src/config/oauth.js` with `assertNative()`, `CODE_VERIFIER_*` and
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
- **The worker** sends the email, the SMS, the Telegram messages and the pushes, runs the tasks (the copy of a
  provider's picture, the revocation of a deleted user's grant) and the jobs; the inbox needs none. Without it: take
  `worker` out of `docker-compose.yml` and the stop step of `.github/workflows/ci.yml`; write no row only a worker takes
  (email, SMS, Telegram and push off, no `claims.picture`, no `revocationUrl`), or it stays `pending`; run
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
