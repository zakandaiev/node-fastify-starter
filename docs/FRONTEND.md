# Frontend contract

The page runs on the origin of the API (`https://<APP_HOST>`, the API under `/api`), or on another host of its site
named in `APP_SITE_HOST`, such as `app.example.com` beside `api.example.com` or a dev server
([Development](#development)). Swagger (`/docs`, dev mode) lists every route.

From another host:

- `fetch()` calls `https://<APP_HOST>/api/…` with `credentials: 'include'`, or no cookie is sent or kept;
- `EventSource` opens there with `{ withCredentials: true }`, a socket on `wss://<APP_HOST>`;
- a sign-in, or the linking of a provider, navigates to `https://<APP_HOST>/api/v1/auth/<id>`;
- the page's CSP names `https://<APP_HOST>` in `connect-src` and `img-src` (with S3, the bucket's origin too), and
  `wss://<APP_HOST>` for a socket;
- the markers carry as `Domain` the closest domain both hosts are under, unless only the port differs: delete one with
  that `Domain` and `Path=/`.

A page of another site gets no cookie of the API: the start refuses an `APP_SITE_HOST` that shares no domain with
`APP_HOST`, and two hosts of a platform's domain, such as `*.vercel.app`, are two sites too. Put the API on a subdomain
of the frontend's domain, or proxy `/api` and `/upload` from the frontend with `APP_HOST` naming its host.

## Answers

```jsonc
{ "status": "success", "data": { … }, "meta": { "requestId": "…" } }
{ "status": "error", "code": "VALIDATION_ERROR", "message": "Validation error", "meta": { "requestId": "…" },
  "validation": [{ "column": "email", "columnValue": "a@b", "operator": "format", "operatorValue": "email" }] }
```

- **Show text by `code`**, the key of your translations, never by `message` or the status alone. `data` is in every
  success, `null` when empty; `204` has no body.
- `422 VALIDATION_ERROR` has up to 20 `validation[]` entries: bind each to the field its `column` names (a dotted path).
- `429`, `503` and `409 REQUEST_IN_PROGRESS` carry `Retry-After`; a `503` without the envelope is a proxy's.
- Show `meta.requestId` (`X-Request-Id`) in an error report: it finds the request in the logs.
- `PATCH`: a missing key keeps its value, `null` clears it where allowed, no field at all is `409 NO_CHANGES`.
- Send no `Content-Type: application/json` without a body (`400`), and none with a broken parameter, such as
  `application/json; utf-8` (`415`).
- Put only a lower-case UUID into a path: an id from the address bar or storage may hold `../` or `?`.

## Lists

The paged lists (users, groups, members) take `limit`, `offset`, `sort` and filters, and answer:

```jsonc
{ "data": [ … ],
  "pagination": { "total": 45, "limit": 20, "offset": 20, "totalPages": 3, "currentPage": 2, "canLoadMore": true },
  "sort": [{ "label": "Newest first", "value": "newest", "isChecked": true, "isDefault": true }],
  "filters": [{ "type": "options", "name": "status", "label": "Status", "isMultiple": true, "isDisabled": false,
    "value": ["active"], "options": [{ "label": "Active", "value": "active", "isChecked": true, "isDisabled": false }]
  }] }
```

- `limit` is 1–100 (20 by default), `offset` 0–10 000, `sort` a `value` of `sort[]`; another value is a `422`.
  `totalPages` and `canLoadMore` stop at that `offset`.
- A filter is `?<name>=<value>`, empty for none; a `"operator": "range"` one is `<name>From` and/or `<name>To`, bounds
  included. `text` matches a substring, `options` takes option values (comma-separated with `isMultiple`), `boolean`
  `true` or `false`, `date` `YYYY-MM-DD` (a whole day), `datetime` ISO 8601 ending in `Z` or `+00:00`.
- `filters[].value` is what was applied (`[from, to]` for a range, `null` for none): draw the controls from the answer.
- **A feed** (notifications) takes `cursor` for `offset` and has no page numbers:
  `"pagination": { "total": 45, "limit": 20, "nextCursor": "…", "canLoadMore": true }`. Read the first page without
  `cursor`, each next one with the `nextCursor` of the page before, until it is `null`; rows added or marked read since
  do not shift the pages. A cursor goes with the `sort` of its page: another `sort` or a broken cursor (a deploy may
  change the order) is a `422`, after which read the first page again. An `offset` is ignored there.

## Signing in

1. `GET /api/v1/auth/providers` gives `data: [{ "id": "google", "name": "Google" }]`: a button each (Google, Telegram
   and Apple built in, [more](RECIPES.md#add-an-oidc-provider)). It never lists the
   [Telegram Mini App](#telegram-mini-app). Apple's button follows Apple's rules for its look.
2. A button navigates the page (a link or `location.assign`, never `fetch`) to `/api/v1/auth/<id>?redirect=<path>`.
3. The API ends with a redirect: to `redirect` (or `/`) with the session cookies, or to `/auth/login?authError=<code>`.
4. `GET /api/v1/auth/me` gives the state: `id` and `scopes`.

`redirect` is a path of the site: one leading `/`, printable ASCII without spaces or `\`, no `.` or `..` segments,
outside `/auth`. Another lands on `/`; one over 512 characters fails with `VALIDATION_ERROR`. `/`, `/auth/login` and
`/auth` are `successPath`, `failurePath` and `signInSection` of `config.oauth`.

`authError` codes:

- `AUTHENTICATION_ERROR`: cancelled, over 10 minutes, the code spent, the flow cookie lost or replaced by a new start.
- `AUTHORIZATION_ERROR`: the account is blocked.
- `CONTACT_TAKEN`: another account holds the email unconfirmed, or as an admin address no provider confirmed, so
  nothing was merged or created: suggest confirming the email in that account, or contacting support.
- `UPSTREAM_ERROR` (the provider failed), `RATE_LIMIT_ERROR`, `SERVICE_UNAVAILABLE_ERROR`, `VALIDATION_ERROR`,
  `SERVER_ERROR`: a generic error with a retry.

**Linking another provider**: refresh first (the callback checks the access token), then navigate to
`/api/v1/auth/<id>?link=true&redirect=<page>`. `<page>` gets `?linked=<id>`, or `?authError=` with a code above,
`IDENTITY_TAKEN` (the provider account is another's), `SESSION_REVOKED`, or `AUTHENTICATION_ERROR` for an access token
expired or of another session (refresh and start again).

## The session

Both tokens are httpOnly cookies. Two readable markers without secrets, on the path `/`, tell the page what is there:
`hasSession` lives as the refresh token (30 days, sliding, 90 days at most), `hasAccess` as the access token (10
minutes).

- **No `hasSession`**: a guest; call neither `/auth/me` nor `/auth/refresh`. SSR redirects a guest by the markers alone.
- **`hasSession` without `hasAccess`**: refresh before the first request.
- **`AUTHENTICATION_ERROR` from another route while `hasSession` is there**: refresh with `force`, then repeat the
  request once.
- **`SESSION_REVOKED` from any route** (signed out elsewhere, revoked, blocked, deleted, or the one idle longest when a
  sixth session starts): delete both markers and go to sign-in, without retries.

Run `POST /api/v1/auth/refresh` (it answers `data: { id, scopes }`) **under a Web Lock**, once for all tabs, checking
`hasAccess` again inside it: another tab may have refreshed. `force` skips that check after an `AUTHENTICATION_ERROR`,
as a marker can outlive its token by a moment.

```js
async function refreshSession({ force = false } = {}) {
  return navigator.locks.request('auth-refresh', async () => {
    if (!force && hasCookie('hasAccess')) return 'refreshed';

    const response = await fetch('/api/v1/auth/refresh', { method: 'POST' });
    if (response.ok) return 'refreshed';

    const code = await readCode(response); // the envelope's code, or null for an answer not ours
    if (code === 'AUTHENTICATION_ERROR' && hasCookie('hasAccess')) return 'refreshed';
    if (code === 'SESSION_REVOKED' || code === 'AUTHENTICATION_ERROR') {
      deleteMarkers();
      return 'signed-out';
    }

    return 'unknown'; // 429, 503: retry later; a 500 or an answer not ours: refresh once more
  });
}
```

A refresh token is single-use: never let an HTTP client, a service worker or a proxy repeat the refresh, or its second
use reads as theft and ends the session.

`POST /api/v1/auth/logout` needs a live access token; its `204` clears the cookies. `GET /api/v1/sessions` lists the
live sessions (`isCurrent` marks this one). `DELETE /api/v1/sessions/:id` ends one, `DELETE /api/v1/sessions` with
`?except=current` all others or with `?scope=all` all; ending the current one clears its cookies.

## Telegram Mini App

While the server has a bot and the Mini App sign-in is on, the page the bot opens as its Mini App signs in by the
`initData` of its launch; otherwise the route answers `404`.

1. **Read `initData` at launch**, before a router touches the hash, and keep a copy in `sessionStorage` for a reload of
   the webview:

   ```js
   const hash = location.hash.slice(1); // past a "path?" prefix, as telegram-web-app.js reads it
   const values = new URLSearchParams(hash.slice(hash.indexOf('?') + 1)).getAll('tgWebAppData');
   const initData = values.length === 1 ? values[0] : null; // several values: none
   ```

   Send the value as it is. Not `Telegram.WebApp.initData`: it keeps the last of several values and refills from its
   own copy in `sessionStorage`.
2. **Sign in a guest alone** (no `hasSession`), and only once the container answers the page's own
   `web_app_request_theme` with `theme_changed` within a few seconds: Telegram's in-app browser has the bridge but stays
   silent. **Never replace or end a session with `initData`**: the Mini App of another bot can open any address of the
   site with `initData` planted in its hash, and its bridge answers too.
3. **Sign out on an action inside the app alone**, never when a page opens: a foreign launch of the sign-out page would
   end the session, and the planted `initData` would then sign the guest into the attacker's account.
4. **Once per launch, at launch**: `POST /api/v1/auth/telegram/mini-app` with `{ "initData": "…" }` sets the session
   cookies and answers `data: { id, scopes }`. `auth_date` is the moment of the opening, and the server takes it for an
   hour: `401 AUTHENTICATION_ERROR` asks to open the Mini App again, never to retry. After a sign-out or
   `SESSION_REVOKED`, the page stays a guest for the rest of the launch.
5. **The launch hash is a live sign-in ticket**: once read, take `tgWebAppData` out of the address
   (`history.replaceState`, the other `tgWebApp*` parameters kept), or scrub it in error and analytics SDKs
   (`beforeSend`). Send `initData` nowhere but this route.
6. **No sign-in in a frame** (`window.top !== window`, `Telegram.WebView.isIframe`): Telegram Web runs the app in a
   cross-site iframe, where the `Lax` cookies are not set.
7. **Serve the page on the domain the bot opens**, with no redirect to another one: the bridge answers that origin
   alone, so after a redirect no guest would sign in.

- Other refusals: `403 AUTHORIZATION_ERROR` (blocked), `422` (`initData` missing, empty or over 8,192 characters).
- The first Mini App sign-in of someone who signed up another way makes a second account, unless that account linked
  Telegram first ([linking another provider](#signing-in)).
- A Mini App sign-in links no chat for notifications ([Linking Telegram](#linking-telegram)); its session shows the
  webview's User-Agent in `GET /api/v1/sessions`.

## Native apps

While the server lists deep links in `APP_NATIVE_REDIRECT_URIS`, an iOS or Android app signs in through the system
browser and holds its own tokens; otherwise `POST /api/v1/auth/token` answers `404`. Call the API through a native HTTP
stack (URLSession, OkHttp, React Native, Flutter, CapacitorHttp): a WebView's `fetch` sends an `Origin` the server
refuses.

1. **For each sign-in**, make a fresh verifier (32 random bytes in base64url) and its challenge,
   `BASE64URL(SHA256(verifier))`. Keep the verifier until the deep link comes, in storage that outlives the process.
2. **Open** `/api/v1/auth/<id>?codeChallenge=<challenge>&redirectUri=<deep link>` in `ASWebAuthenticationSession` or
   a Custom Tab, never in a WebView. The ids come from `GET /api/v1/auth/providers`; `<deep link>` is an item of the
   list, character for character.
3. **The browser comes back** to `<deep link>?code=<code>`, or `?authError=<code>` with the codes of
   [Signing in](#signing-in) (`VALIDATION_ERROR` is a bug of the app). No deep link (the sheet closed, over 10 minutes
   at the provider, a cleared cookie jar) is a cancel: drop the verifier and start again. Take a deep link only while
   its sign-in is pending.
4. **Exchange at once**: `POST /api/v1/auth/token` with `{ "code", "codeVerifier" }` gives `data: { id, scopes,
   accessToken, refreshToken, accessExpiresIn, refreshExpiresIn }`, the lifetimes in seconds from the answer. The
   code lives a minute.
   - `401 AUTHENTICATION_ERROR`: the code is unknown, expired, spent or of another verifier: sign in again.
   - `403 AUTHORIZATION_ERROR`: the account is blocked.
   - `429`, `503`, `500` or a dropped connection: send the same body again while the code lives; a `401` then means
     the first exchange landed and its answer was lost: sign in again.
5. **Keep both tokens** in the Keychain (`…ThisDeviceOnly`, not synchronizable) or the Keystore, out of backups: a
   restored copy refreshes as a thief. Send `Authorization: Bearer <accessToken>` to every route, streams and sockets
   too, and a `User-Agent` that names the app and the device, such as `Notes/2.1 (iPhone15,2; iOS 18.2)`: the session
   list shows the one of the last refresh.
6. **Refresh** before `accessExpiresIn` runs out, or once after an `AUTHENTICATION_ERROR` from another route:
   `POST /api/v1/auth/token/refresh` with `{ "refreshToken" }` gives the same answer. One refresh at a time for the
   whole app, its extensions too; store the new pair before using it; refresh in the foreground or under a
   background-task assertion.
   - `SESSION_REVOKED`: delete the tokens and sign in.
   - `AUTHENTICATION_ERROR`: if the stored token changed meanwhile, another refresh won: use it; otherwise sign in.
   - `429`, `503`: keep the token and retry after `Retry-After`.
   - `500` or a dropped connection: refresh once more with the same token; `SESSION_REVOKED` on it means sign in.
   - A refresh token works once: no layer may repeat these requests by itself (OkHttp
     `retryOnConnectionFailure(false)`, no retry interceptor), or the second use ends the session as a theft.
7. **Sign out**: `POST /api/v1/auth/logout` with a live access token (refresh first if it has run out), then delete
   the tokens whatever the answer. `GET` and `DELETE /api/v1/sessions` take the Bearer token too.

- **Deep links.** A reverse-domain scheme (`com.example.app:/oauth`) works on every OS version, but another app on the
  device may claim it ([SECURITY](SECURITY.md#another-app-can-claim-a-custom-scheme)). A claimed `https://` link is
  caught by `ASWebAuthenticationSession.Callback.https` (iOS 17.4+) and Android App Links; it lives on a host that
  serves no page of the site, and the page there opens the app with the same query and loads no third-party script,
  as a browser may keep the link.
- An app links no other provider: linking is done on the site.
- **Development**: the iOS simulator reaches the API on `localhost`; an Android emulator after
  `adb reverse tcp:4173 tcp:4173`.

### Sign in with Apple in an app

While the server lists the app in `APP_OAUTH_APPLE_BUNDLE_IDS`, an Apple app signs in by its own sheet, in place of the
system browser:

1. Request `ASAuthorizationAppleIDProvider().createRequest()` with `requestedScopes = [.fullName, .email]`: without
   `.email` Apple gives no address, and each sign-in of the app clears the one the site has from Apple.
2. On success, `POST /api/v1/auth/apple/native` with `{ "bundleId", "authorizationCode", "firstName", "lastName" }`:
   the bundle id of the app, the `authorizationCode` of the credential as a UTF-8 string, and the `givenName` and
   `familyName` of its `fullName`, which the sheet gives at the first consent alone (send them then, or leave them out).
   The answer and its errors are those of step 4 of [Native apps](#native-apps), plus `409 CONTACT_TAKEN` and
   `502 UPSTREAM_ERROR` as in [Signing in](#signing-in): keep the pair and refresh it the same way. A `401` means the
   code was spent or is over 5 minutes old: show the sheet again.
3. The person is one for the site and the app: a sign-in with Apple on either reaches the same account.

Deleting the account (`DELETE /api/v1/users/me`) also revokes the grant at Apple, as the App Store asks: the next
sign-in shows Apple's consent and gives the name again.

## API keys

A settings page of the user's keys, `/settings/api-keys` (the link of the notice `user.api_key_created`), works with the
session; a key never reaches these routes, the profile or the sessions.

- `GET /api/v1/api-keys` gives `data: [{ id, name, scopes, lastUsedAt, createdAt }]`, newest first; `lastUsedAt` is
  `null` until the first use and moves at most once an hour.
- `POST /api/v1/api-keys` with `{ "name", "scopes" }` answers `201` with `data.key` once: show it with a copy button
  and say it will not be shown again; never store it. `scopes` are action codes the user holds (`GET /api/v1/auth/me`;
  `users:*` holds every `users:` action, `*` every action), never a wildcard. `403 AUTHORIZATION_ERROR`: a scope the
  user does not hold; `409 API_KEY_LIMIT`: 10 keys already.
- `DELETE /api/v1/api-keys/:id` (`204`) is the only way to stop a key: signing out and ending every session leave it.

## Rights

`scopes` are codes such as `groups:read`. A code is granted by itself, by `*` (full access) or by `<resource>:*`
(`groups:*` is every action on groups). Show a control when the scopes grant its code; the API decides anyway
(`403 AUTHORIZATION_ERROR`). A change of groups reaches the scopes at the next refresh.

- `GET /api/v1/groups/scopes` gives `{ code, name, description }`: translate by `code`.
- Managing a group or its members takes holding all it grants, and never one's own memberships. `scopes` of a `PATCH`
  is the whole list. The members list also needs `users:read` or `users:manage`.
- The system group `admin` (`isSystem`) keeps its slug, which no other group takes, and its full access; it is never
  deleted, and its last active member stays, even against their own account deletion: `409 GROUP_PROTECTED`.

## Profile and users

- `PATCH /api/v1/users/me` takes `firstName`, `lastName`, `locale` (`en`, `uk`), `timezone` (as
  `Intl.DateTimeFormat().resolvedOptions().timeZone` gives it) and `avatar` ([Files](#files)); the email changes only by
  a code, and the phone too ([Confirming a contact](#confirming-a-contact)). A name
  is one word of letters, a hyphen or an apostrophe inside, up to 40 characters. `locale` and `timezone` shape the
  notifications (English and UTC without them).
- `DELETE /api/v1/users/me` deletes the account and ends every session; its `204` clears the cookies.
- `/api/v1/users` manages people: `users:read` or `users:manage` reads, `users:manage` changes, blocks, unblocks and
  deletes those who hold no scope one lacks, never oneself (`403`). An email set here counts as confirmed. A block ends
  every session and keeps the person out; a deletion is no ban.

## Confirming a contact

While the server sends email, a user sets or confirms their email by a code; without it these routes answer `404`. A
phone works the same way under `/api/v1/users/me/phone` with `{ "phone" }` while the server sends SMS, below the steps.

1. `POST /api/v1/users/me/email/code` with `{ "email": "anna@example.com" }` sends 6 digits there and answers
   `{ expiresIn, resendIn }` in seconds. The profile does not change yet.
2. `GET /api/v1/users/me/email/code` gives the live code's `expiresIn`, `resendIn`, `attemptsLeft` and `delivery`:
   `pending`, `sent` (the mail server took it) or `undeliverable` (refused: ask to check the address). Poll it while the
   step is open; after a reload it restores the step but the address, which nothing returns: keep the one you sent (in
   `sessionStorage`, say), as another address counts as a wrong code. `409 CODE_EXPIRED` means there is no code.
3. `PUT /api/v1/users/me/email` with `{ "email", "code" }` makes the address the user's confirmed email and answers the
   user. Repeated after a lost answer, it answers the user again.

- Refusals: `409 NO_CHANGES` (already the confirmed, working address); `429` with `Retry-After` (a new code waits a
  minute after the live one and a user takes 10 a day, which `resendIn` tells ahead; an address takes 20 a day from
  other users, told by `Retry-After` alone);
  `409 CODE_INVALID` with `data.attemptsLeft` (`0`: used up); `409 CODE_EXPIRED` (send a new code); `422` on `email`
  (another account holds it); `409 CONTACT_TAKEN` (an admin address no sign-in identity of the user confirms).
- A new code ends the one before it; the code is one string of digits, without spaces.
- The email comes back in lower case and with its domain in Unicode, sent in punycode (`xn--…`) or not: both are one
  address. Ask for it in an `<input type="text" inputmode="email">`: `type="email"` refuses such a domain in Safari, and
  in Chrome and Edge when a script sets it.
- A changed email is told in the inbox and the linked Telegram chat, and to the old address while it was confirmed and
  took mail; a provider sign-in with the new address then signs into this account.
- `emailUndeliverableAt` of the user is set when the mail server refused the email for good, with a notice in the inbox:
  mail still goes there and a delivery clears it. Show a banner that asks to confirm the address again or to change it.

**A phone** goes in E.164 with its `+` (`+380001234567`; spaces, dots, hyphens and brackets are taken) and comes back
as `phone`, with `phoneVerifiedAt`; `DELETE /api/v1/users/me/phone` removes it at any time (`204`).

- `delivery` adds `delivered`: the provider reported the SMS reached the phone. `sent` may stay for good, as some
  networks report nothing; `undeliverable` asks to check the number.
- `422` on `phone` with `operator: "callingCode"` and the codes in `operatorValue`: the server does not text that
  country, or no provider reaches the number. All users together take a daily cap of SMS: past it, `429` for everyone.
- Another account may hold the same number; a phone signs nobody in.
- While the server checks a captcha, `POST /api/v1/users/me/phone/code` takes a token of the action `phone_code`
  ([Captcha](#captcha)).

## Linking Telegram

While the server has a bot, a user links a Telegram chat; without it, the link route answers `404`. A
[Mini App](#telegram-mini-app) sign-in links no chat: only this link does.

1. `POST /api/v1/users/me/telegram/link` answers `{ url, expiresIn }`: open `url` (`https://t.me/<bot>?start=…`) at
   once, as a link or a QR code, and show it to nobody else: whoever presses Start in it first gets the notices of the
   account. It lasts `expiresIn` seconds and links one chat; a new link ends the one before it; 3 a minute (`429`).
2. The user presses Start in Telegram. Poll `GET /api/v1/users/me` until `telegramLinkedAt` is set or changes, up to
   `expiresIn`; the chat hears it too.

- Another chat replaces the linked one. A chat linked to another account stays there, and the bot says so in the chat;
  `/stop` sent in a chat unlinks it.
- `telegramUndeliverableAt` is set while the user blocks the bot: ask them to unblock it (Restart in the chat).
- `DELETE /api/v1/users/me/telegram` unlinks (`204`), with or without a bot; the inbox, a confirmed email and the chat,
  unless it blocked the bot, are told.

## Files

A route with files, here `PATCH /api/v1/users/me`, also takes `multipart/form-data` of its JSON fields; another route
answers a form `415`.

- Send a `FormData` body without `Content-Type`, which the browser writes with the boundary (`400` otherwise), and
  `method: 'PATCH'` in capitals: `fetch()` never upper-cases it.
- Fields are text: numbers and booleans are read as in a query, a repeated name is a list, and `null` is `null` where
  allowed (`avatar=null` removes it). A missing field, an empty file input too, keeps its value. A file field takes
  only a file, never a URL.
- `accept="image/jpeg,image/png,image/webp"`: JPEG first (Safari turns HEIC into the first type), no spaces (an Android
  WebView does not trim them).
- The avatar is one image up to 5 × 1024 × 1024 bytes, stored as WebP up to 512 pixels a side, without EXIF. The
  server reads a whole form before it refuses: check `file.size` first. A request must arrive within 2 minutes.
- A refused file is a `422` with the field in `column`, `operator` `maxSize`, `mime`, `image` (unreadable),
  `maxPixels`, `maxFiles` or `totalMaxSize`, and the limit in `operatorValue`.
- `413`: over 16 KB of text, 50 fields and files, or 12 MB in all; a proxy's `413` has no envelope. `503` with
  `Retry-After`: busy with other uploads. A refused form stores nothing.

`avatarUrl` is the full address of the file, under `/upload/` or in an S3 bucket, or `null`. An address never changes
its content and is cached for a year: show the latest `avatarUrl`, never a cache-busting query. Whoever has the address
gets the file. An S3 address is signed and lives 3.5 days at least: keep it no longer, take a fresh one from the API. A
provider's picture fills an empty avatar a moment after a sign-up, a merge or a link.

## Notifications

- `GET /api/v1/notifications` (newest first, filter `isRead`, a [feed](#lists)) gives `title`, `body` and `url` (a
  path or `null`) in the language and the time zone of the profile at each read. A badge is `pagination.total` of
  `?isRead=false&limit=1`.
- `PUT /api/v1/notifications/:id/read` marks one read, `PUT /api/v1/notifications/read` all.
- The notices of a new sign-in method, a changed email and a linked or unlinked Telegram chat link to
  `/settings/sessions` (`config.notification.links`): build that page to end a stranger's session. The notice of an
  email that bounces links to `/settings/email`, that of a blocked bot to `/settings/notifications`.
- A new one comes as an event of the stream ([Live updates](#live-updates)). An email, a Telegram message or a
  [push](#push) goes a moment later.
- `GET /api/v1/notifications/channels` lists the channels the server sends by, for a settings page: `channel` (`web`,
  `email`, `sms`, `telegram`, `push`), `isMutable`, `isMuted` and `isReachable` (a notice reaches the user there now: a
  confirmed contact, a linked chat with the bot unblocked, any device of a live session). A mutable channel has a
  switch: `PATCH /api/v1/users/me` with `isEmailMuted`, `isSmsMuted`, `isTelegramMuted` or `isPushMuted`, `true` or
  `false`. A switch silences what may be silenced, such as the welcome; security notices and codes still go.

## Live updates

`GET /api/v1/notifications/stream` pushes the new notifications of the user as server-sent events. Open it only with
`hasSession`, after a refresh when `hasAccess` is missing ([The session](#the-session)), and keep one for the whole
browser: one tab holds it under a Web Lock and shares its events over a `BroadcastChannel` (a browser opens 6
connections to a host over HTTP/1.1).

```js
const stream = new EventSource('/api/v1/notifications/stream'); // another host: { withCredentials: true }

stream.addEventListener('open', () => readBadgeAndList());
stream.addEventListener('notification', (event) => showOnce(JSON.parse(event.data))); // drop an id already shown
stream.addEventListener('reset', () => readBadgeAndList());
stream.addEventListener('close', () => { stream.close(); signOut(); }); // data: {"code":"SESSION_REVOKED"}
stream.addEventListener('error', () => { if (stream.readyState === EventSource.CLOSED) reopenLater(); });
```

- An event's `id` is the notification's and its data the item of the list. The browser sends the last id back when it
  reconnects by itself, and the stream replays what came after it; a reconnect may repeat one, so drop a known id.
- Read the badge and the first page of the list on every `open` and on `reset`: a stream that has just opened sends
  nothing old, and `reset` means it cannot tell what was missed.
- **`close` ends the session**: clear both markers and sign in again, without retries.
- **A refused open is final for `EventSource`** (`401`, `429`, `503`, a deploy): it fires `error` with `readyState`
  `CLOSED` and never retries. Then refresh if `hasAccess` is gone (`refreshSession()`), and open a new one after a
  jittered backoff of a few seconds, growing to a minute.
- A dropped stream comes back by itself after its `retry`; a deploy hands each stream a later one, 3–13 s.

**Sockets**: a route a module adds with `websocket: true` (the core has none) carries messages both ways. Open it as the
stream, with `hasSession` and after a refresh when `hasAccess` is missing, one for the whole browser in the tab that
holds the stream. The cookie signs it in: a browser sends no `Authorization` on a socket, and no token goes into its
URL.

```js
const socket = new WebSocket(`wss://${location.host}/api/v1/rooms/socket`); // ws:// over http

socket.addEventListener('open', () => {
  socket.send(JSON.stringify({ type: 'room.join', id: crypto.randomUUID(), data: { roomId } }));
});
socket.addEventListener('message', (event) => takeFrame(JSON.parse(event.data))); // an answer by id, a push by type
socket.addEventListener('close', (event) => reopenLater(event)); // by the codes below
```

- A message is `{ "type", "id", "data" }`. An `id` of 1 to 36 printable ASCII characters without spaces (a UUID fits)
  asks for an answer: one frame with that `id`, `{ "type", "id", "status": "success", "data" }` or an error. Without an
  `id` only a failure is answered. A push is `{ "type", "status": "success", "data" }`. Answers come in the order of
  the messages.
- An error frame is `{ "type": "error", "id", … }` with the body of an HTTP error ([Answers](#answers)), and the socket
  stays: show it by `code`. `NOT_FOUND_ERROR` is a type the server does not know yet; `SERVICE_UNAVAILABLE_ERROR`: send
  again later.
- A message takes up to 16 KiB; a socket sends up to 60 in 10 s, with up to 60 not yet handled.
- The server closes with the code of the error as the `reason`, `1009` aside. By the close:
  - **before `open`** (`1006`): the server refused the handshake (`401`, `403`, `429`, `503`), which a page cannot
    read: refresh if `hasAccess` is gone, then open a new one after a jittered backoff, growing to a minute;
  - **`1001`**: a deploy; open a new one after a random 3–13 s;
  - **`4401`**: the session ended: clear both markers and sign in again, without retries;
  - **`1003`, `1008`, `1009`**: a bug of the page (binary, a malformed or oversized frame, a flood) or a refusal its
    `reason` names: no reconnect loop;
  - **`1011`, or `1006` after `open`**: back off and open a new one.

## Push

While the server sends through FCM, an app gets as pushes the notices of its user that have one (in the core, the
security notices), and while it sends through Web Push, a browser does; without the provider, its routes answer `404`.
A device gets them while the session it registered under lives, so a sign-out stops them.
`DELETE /api/v1/notifications/push` (`204`) turns off the device of this session until it registers again; `isPushMuted`
silences on every device what may be silenced; `isReachable` of `push` means any device.

**An app** (the Firebase SDK):

- `PUT /api/v1/notifications/push/fcm` with `{ "token" }`, the registration token (`204`), after every sign-in or token
  exchange, on every start while it may show notifications, and on a new token (`onNewToken`): a new session gets
  nothing until then.
- A push shows `title` and `body`; its `data` holds `type`, the type of the notification, and `url`, an address of the
  site, left out without one. A tap opens `url`.
- iOS needs the APNs key of the app in the Cloud Messaging settings of the Firebase project.

**A browser** registers on every load while it may show notifications, and after every sign-in. The first subscription
comes from a click, as Firefox and Safari ask for the permission only then; on iOS, only a web app added to the Home
Screen gets pushes.

```js
const toBase64Url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

async function registerPush() {
  await navigator.serviceWorker.register('/sw.js');
  const registration = await navigator.serviceWorker.ready;
  const { data: { publicKey } } = await (await fetch('/api/v1/notifications/push/webpush')).json();
  let subscription = await registration.pushManager.getSubscription();

  if (subscription && toBase64Url(subscription.options.applicationServerKey) !== publicKey) {
    await subscription.unsubscribe(); // made for another key: no push reaches it
    subscription = null;
  }

  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });

  return fetch('/api/v1/notifications/push/webpush', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...subscription.toJSON(), // endpoint, keys: { p256dh, auth }
      applicationServerKey: toBase64Url(subscription.options.applicationServerKey),
    }),
  });
}
```

```js
// sw.js
self.addEventListener('push', (event) => {
  const { tag, title, body, url } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, { body, tag, data: { url } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url } = event.notification.data;
  if (url) event.waitUntil(clients.openWindow(url));
});
```

- A push is `{ tag, type, title, body, url }`: `tag` is the id of the notification, so a retry replaces it; `url` is an
  address of the site or `null`.
- `409 PUSH_KEY_MISMATCH` (a subscription of another key) or `409 CONTACT_TAKEN` (another session holds the endpoint
  with other keys): unsubscribe, subscribe again and `PUT` once more.
- `422` on `endpoint` with `operator: "pushService"`: the push service of the browser is none the server sends to;
  `operatorValue` lists those it does.
- To turn pushes off, a page unsubscribes too after the `DELETE`, and the page or the app keeps that choice: its next
  `PUT` turns them on again.

## Reporting errors

`POST /api/v1/log/error` alerts the admins to an error of the page: `url`, `error` (`message` required, `name`,
`stack`, `source`, `line`, `column`) and `client` (`release`, `language`, `timezone`, `viewport`, `isOnline`); any
other field is dropped.

- Report each error once (`error` and `unhandledrejection` listeners) and drop a failed report, or it reports itself.
- A page needs no token: its `Origin` is that of `APP_HOST` or `APP_SITE_HOST`, or one of `APP_CORS_ORIGINS` (another
  is `403 ORIGIN_ERROR`). A server that renders pages sends `Authorization: Bearer <APP_LOG_API_KEY>`. Neither is
  `401`.
- Up to 64 KB (`413`), 20 reports a minute or 100 with the key (`429`).

## Retrying a write

A route that takes `Idempotency-Key` (Swagger lists it; `POST /api/v1/groups` does) answers a retry of the same
request with its first answer instead of running it again:

```js
const key = crypto.randomUUID(); // one per press of the button
await fetch('/api/v1/groups', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
  body: JSON.stringify(group),
});
```

- The key: 1 to 255 printable ASCII characters without spaces; a UUID fits. Without the header the route runs every
  time.
- Keep the control disabled while the action runs, and send the same key and body with every retry of it: after a
  network error, a `5xx` or a `429`, and after the forced refresh on `AUTHENTICATION_ERROR`.
  `409 REQUEST_IN_PROGRESS` lasts until the first run ends, up to 2 minutes: repeat after `Retry-After`, never under
  a new key.
- A new action or a changed body takes a new key: an old one answers `409 IDEMPOTENCY_KEY_REUSED`, a bug of the page.
- The first answer, a `4xx` too, comes back for an hour, with the `meta.requestId` of the retry.
- `crypto.randomUUID()` needs HTTPS or `localhost`; elsewhere build the key from `crypto.getRandomValues()`.
- On a route with a captcha each attempt takes a new token, and the key stays.

## Captcha

While the server has `APP_RECAPTCHA_SECRET`, a route with a captcha (Swagger names its action) takes the token of a
reCAPTCHA v3 key in `X-Captcha-Token`:

```js
// <script src="https://www.google.com/recaptcha/api.js?render=SITE_KEY"></script>
await new Promise((resolve) => { grecaptcha.ready(resolve); });
const token = await grecaptcha.execute(SITE_KEY, { action: 'phone_code' });
await fetch('/api/v1/users/me/phone/code', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Captcha-Token': token },
  body: JSON.stringify({ phone }),
});
```

- Execute right before each request: a token lives two minutes and serves one check, even when the request then fails.
- `400 CAPTCHA_ERROR`: execute again and send once more, then show an error. A script that never loads (an ad blocker,
  no consent) gives no token: wrap `ready` and `execute` in a timeout and say the check is unavailable. `502`: Google
  failed, try later. A low score never refuses.
- The page's host must be that of `APP_HOST`, `APP_SITE_HOST` or one of `APP_CORS_ORIGINS`; use a key of its own for
  `localhost`.
- CSP: `script-src https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/`, `frame-src
  https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/`, `connect-src
  https://www.google.com/recaptcha/`, or a nonce on the script tag.
- Hide the badge (`.grecaptcha-badge { visibility: hidden; }`) only with "This site is protected by reCAPTCHA" near the
  form.

## Development

- **Dev sign-in** (`APP_MODE=dev`, this machine only): `POST /api/v1/auth/login-dev` with
  `{ "email": "anna@example.com" }` signs in as that email, making the account if needed; it sets the cookies and gives
  `data.accessToken` for Swagger and curl.
- **Origin**: a `POST`, `PUT`, `PATCH`, `DELETE` or socket upgrade of an unknown origin is `403 ORIGIN_ERROR`, and a
  proxy passes the page's `Origin` on: name the dev server in `APP_SITE_HOST`, another port of the API's host
  (`localhost:5173` beside `APP_HOST=localhost:4173`), or in `APP_HOST` behind a proxy. `127.0.0.1` beside `localhost`,
  or `app.localhost` beside `api.localhost`, are two sites, which the start refuses. Without a proxy, the page calls
  the API as from [another host](#frontend-contract).
- **Proxy**: forward the address of the browser and keep `Host`, or every device that reaches the dev server counts as
  this machine. On the disk, `avatarUrl` is built on `APP_PROTOCOL` and `APP_HOST`: when they name the dev server, proxy
  `/upload` too. `ws: true` passes a socket on.

```js
// vite.config.js
export default { server: { proxy: {
  '/api': { target: 'http://127.0.0.1:4173', xfwd: true, changeOrigin: false, ws: true },
  '/upload': 'http://127.0.0.1:4173',
} } };
```
