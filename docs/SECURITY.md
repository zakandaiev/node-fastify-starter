# Security

## Scope

Protections hold when:

- a browser [frontend](FRONTEND.md) of the same site, on `https://<APP_HOST>` or on another host (`APP_SITE_HOST`),
  calls `/api` with its cookies; two hosts of a platform's domain, such as `*.vercel.app`, are two sites;
- an [edge proxy](#the-edge-proxy) ends TLS, names the client and limits what the app does not;
- MariaDB and Redis sit on a private network that only the app reaches;
- `APP_MODE=prod`, the default.

`Authorization: Bearer` also takes the access token (curl, servers, [native apps](FRONTEND.md#native-apps)) and, on the
routes that opt in, an [API key](GUIDE.md#910-api-keys).
The app trusts its environment, database, Redis and upload folder or bucket; nothing is encrypted at rest.

## What is protected

- **[Tokens](GUIDE.md#91-tokens-and-their-transport):** httpOnly, host-only, `SameSite=Lax` cookies, `Secure` with
  `APP_PROTOCOL=https`: access for 10 minutes on `/api`, refresh for 30 days on its route; HS256; only a hash of the
  refresh token is stored. The [markers](GUIDE.md#92-marker-cookies) hold no secret: with a frontend on another host
  (`APP_SITE_HOST`) they take the domain both hosts share, and every host under it reads, writes and deletes them. A
  [native app](GUIDE.md#99-native-apps) gets the pair in a JSON body, never in a URL: its deep link carries a code of a
  minute, bound to its PKCE challenge, which only a listed deep link receives.
- **[CSRF and CORS](GUIDE.md#11-guards-in-one-line):** a `POST`, `PUT`, `PATCH`, `DELETE` or WebSocket upgrade from an
  `Origin` outside those of `APP_HOST`, `APP_SITE_HOST`, `APP_CORS_ORIGINS` and the route's `security.crossSiteOrigins`
  is `403`; CORS serves the first three alone: only origins you serve, never a dev server in production. Keep every
  `GET` but a sign-in free of writes; a socket's messages may write, as its upgrade is checked.
- **[Refresh](GUIDE.md#94-refresh-theft-and-races):** rotates the token; a replaced one used again revokes the session
  as a theft, with an alert. A session lasts 30 days idle, 90 at most, up to 5 per user.
- **[Revocation](GUIDE.md#93-revocation-at-once):** a sign-out, block or deletion acts on the next request and closes
  the session's streams and sockets at once (in other processes within 10 minutes, if Redis did not take it); Redis
  and the database both down give `503`. Block and delete through the API: SQL by hand leaves sessions alive up to 10
  minutes.
- **[Sign-in](GUIDE.md#96-oidc):** OIDC with PKCE (S256), or the nonce of the flow for Apple, which has no PKCE; no
  passwords; the flow is bound to its browser, a provider link to its session, the landing page to this site. Apple's
  cross-site POST to its callback, taken from `appleid.apple.com` alone, reads no cookie and only sends the browser on
  to the GET, where the checks are. An email joins an account only when a provider confirmed it, and
  `APP_ADMIN_EMAILS` grants admin then alone. A user confirms their own email by a code mailed there; an address of the
  admin list also needs a provider that confirms it. A [Telegram Mini App](GUIDE.md#98-telegram-mini-app) signs in by
  `initData` whose HMAC, keyed through the bot token, is compared in constant time and whose `auth_date` is under an
  hour old; it brings no email, so it merges nothing.
- **[API keys](GUIDE.md#910-api-keys):** only a SHA-256 is stored, the key is shown once; it works only on routes with
  `security.apiKey`, never on the account, the sessions or its own routes; it holds the action codes it was made with
  that its owner still holds, also as the ceiling of a change of users or groups. Deleting it refuses it at once in its
  process, within 2 s in the others; blocking the owner deletes their keys, so an unblock brings back none made while
  the account was in other hands.
- **[Rights](GUIDE.md#10-authorization-groups-and-scopes):** scopes are checked before the body; a change of users or
  groups judges its actor by the database, and nobody grants what they do not hold; another user's object is `404`.
  Reads trust the token up to 10 minutes: block a user to cut access at once. A
  [stream](GUIDE.md#live-updates) trusts the session, checked before every read, not the token. A socket trusts the
  session, checked at each message and at the beat after a push; its scopes are those of its upgrade.
- **[Rate limits](GUIDE.md#12-rate-limit)** (`src/config/rate-limit.js`), before auth, by the user of a checked token
  or the guest's address: a guest 100 a minute, a user 300, a route that signs in, refreshes, exchanges a code or makes
  an API key 10 (the Mini App sign-in by the Telegram user of a checked `initData` and the address, the refresh of a
  native app by the user of the checked token of its body and the address, once the body is parsed),
  `POST /api/v1/log/error` 20, an open of a stream or a socket 30; past 30 over, a ban with an alert. One-time codes
  count their attempts and caps in the database. A process holds 10 streams and sockets a user and 5,000 in all.
- **[Captcha](GUIDE.md#11-guards-in-one-line):** with `APP_RECAPTCHA_SECRET`, a route with `security.captcha` takes a
  request only with an unused reCAPTCHA v3 token of its action, solved on a host of the allowed origins; it is checked
  after the limiter, auth and scopes, before the body. `POST /api/v1/users/me/phone/code` has one.
- **[Webhooks](GUIDE.md#sms-providers-and-failover):** a provider's report is taken only with its signature (Twilio:
  HMAC-SHA1 with the auth token over `APP_PROTOCOL://APP_HOST`, the path, the query and every parameter of the form,
  compared in constant time, the account checked); a body other than the form is `415`, a form without that signature
  `401` with a deduped alert. A replayed report
  changes nothing: the first final one wins. The form parser exists on these routes and on a provider's form callback
  alone. Telegram's updates need
  `X-Telegram-Bot-Api-Secret-Token`, an HMAC of the bot token, compared in constant time before the body is read.
- **[Telegram](GUIDE.md#telegram):** a chat is linked by a deep link of 43 random characters, for 10 minutes and one
  chat, whose SHA-256 alone is stored; a chat another account holds never moves, and the chat a change or an unlink
  leaves is told; the chat id is never answered or logged. A user's switches never silence a security notice or a code.
- **[Push](GUIDE.md#push):** a device gets pushes only while the session it registered under lives. The endpoint a
  browser gives is posted to only on a listed push service, over https to public addresses, with no port of its own and
  no redirect followed; it moves to another session only with the `auth` secret it was made with.
- **[Input and output](GUIDE.md#7-schemas-one-source-of-truth):** an `/api` or `/health` route without `security` or a
  typed response schema stops the start; JSON is not coerced, unknown keys drop, a body takes 16 KB by default,
  `pattern` and `format` need `maxLength` (a schema shared by `addSchema()` and the keys of `patternProperties` escape
  the check); the response schema filters what leaves, the `200` of each message and event what a socket sends; a `5xx`
  in production hides its error.
- **[SQL](GUIDE.md#63-the-lexer-and-the-operations-on-sql):** values bind by name, columns come from code; no `?`,
  executable comments, second statement or `LOAD DATA LOCAL`; an unsafe `sql_mode` stops the start.
- **[Outbound calls](GUIDE.md#13-http-in-and-out):** a URL from outside goes through `fetchExternal()`: allowed hosts,
  public addresses pinned after DNS, each redirect checked, size and time capped; `fetchUpstream()` and `fetchJson()`
  only for your config's addresses.
- **[Files](GUIDE.md#14-files):** type by the first bytes (JPEG, PNG, WebP, PDF), names by the server, limits in
  `src/config/upload.js`; images re-encoded without metadata; non-images as downloads, with `nosniff` from the disk
  (an S3 object cannot carry it). A public route with `files` takes a guest's files.
- **[Headers](GUIDE.md#20-more-on-security):** helmet; in production a CSP of `default-src 'none'`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HSTS.
- **Audit:** `writeAudit()` records the actions of `src/enums/audit-action.js` in the change's transaction, without
  emails or names.
- **Logs and alerts:** [no secrets](#what-never-reaches-the-logs).
- **[Dev sign-in](GUIDE.md#97-dev-sign-in):** `POST /api/v1/auth/login-dev` exists in dev mode only, for loopback
  with a `Host` of this machine or `APP_HOST`; it alerts once an hour per user.
- **[Overload](GUIDE.md#17-health-and-observability):** `503` while the event loop lags; a request has 2 minutes; 50 queries may
  wait for the pool.
- **[Container](GUIDE.md#23-docker-and-deploy):** the image runs as `node`, holds no `.env` or keys and skips install
  scripts; compose runs it read-only, without capabilities, ports on `127.0.0.1`. Its MariaDB `root` and Redis
  `default` users are for development and CI: production makes its own [accounts](GUIDE.md#the-database-account).
  Rebuild with `--pull` after each release of Node 26: the older ones get no fixes. CI runs `npm audit --omit=dev`.

## What is not protected

### Login CSRF through a planted flow cookie

A sibling subdomain or a forged HTTP answer can plant the attacker's `oauthState`, or `accessToken` on a longer path
such as `/api/v1`, and sign the victim into the attacker's account. A frontend on another host (`APP_SITE_HOST`) can do
so too, as can a script injected into it; the HSTS of the API covers its own host and subdomains alone. **Do:** keep
content you do not control off the parent domain and its subdomains; send HSTS with `includeSubDomains` from the parent
domain; show who is signed in.

### Login CSRF through the Mini App of another bot

The Mini App of any bot can open any address of the site with the attacker's `initData` planted in its hash, and it
runs in Telegram, so the bridge answers: a page that signs a guest in by it puts them into the attacker's account.
Telegram's webview shares its cookie jar with the Mini Apps of other bots and its in-app browser, so that session is
still there at the next launch. The [frontend contract](FRONTEND.md#telegram-mini-app) never replaces or ends a session
with `initData`, which leaves only a guest exposed. **Do:** keep to that contract; show who is signed in.

### initData signs in whoever holds it, for an hour

Nothing spends `initData` or binds it to a browser: until an hour after the opening (`config.oauth.miniApp.maxAge`), it
signs whoever sends it in as its Telegram user, within the limit of the route. The launch address holds it, so a script
of the page that sends `location.href` on (an error or analytics SDK) leaks it. **Do:** take `tgWebAppData` out of the
address once read and scrub it in such SDKs; keep `maxAge` short.

### A code is bound by PKCE or by the nonce alone

A provider that skips the `code_verifier` check lets a stolen code sign another browser in as the victim, unless its
record sets `isPkceSupported: false`: then the `id_token` must carry the nonce of the flow, as Apple's does. **Do:** add
only providers that check PKCE or carry the nonce back.

### The name Apple posts is not signed

Apple sends the name of the first consent in the form, not in the `id_token`, and the sheet of an app hands it over in
its request: whoever runs the flow chooses it. It only fills an empty name, and it is held to a name of letters.

### The refresh tokens of Apple are kept in clear

`provider_tokens` keeps the refresh token of each sign-in through Apple, to revoke it when the user is deleted. It
works only with a client secret that `APP_OAUTH_APPLE_PRIVATE_KEY` signs, and Apple lets it do no more than refresh
and revoke.
**Do:** keep backups of the database as private as that key.

### A page script or a leaked access token can make an API key

A script on a page of the site, or anyone with a live access token, can `POST /api/v1/api-keys` and read the key from
the answer: up to every action its user holds, with no expiry. Signing out, ending every session and a new JWT secret
leave it; only deleting it, blocking the user or deleting the user stops it. The owner gets the notice
`user.api_key_created` on every channel, and the audit names the key of each change it makes. **Do:** keep scripts you
do not control off the site; answer that notice; add a recent sign-in check before key creation if your users hold
wide scopes.

### Another app can claim a custom scheme

PKCE keeps the code of a native sign-in from an app that only sees the deep link, not from one that starts a sign-in
itself. An app that claims your scheme opens the start with its own challenge; the person picks their account at the
provider, whose page names your site and not the app; the code comes back to that app, which exchanges it for a session
of up to 90 days (RFC 8252 §8.6). A refresh token taken from an app's storage likewise works until the app's own next
refresh, which then ends the session as a theft. **Do:** prefer a claimed `https://` link on a host that serves no page
of the site where the platforms take one; keep tokens in the Keychain or the Keystore, out of backups.

### Deleting an account or changing its email needs no recent sign-in

`DELETE /api/v1/users/me` and `PUT /api/v1/users/me/email` need a live access token only: an XSS or a leaked Bearer
token deletes the account, or confirms the attacker's address on it, and a confirmed email lets a provider sign-in with
it into the account for good. The inbox and a linked Telegram chat are told of a change, and the old address too
while it was confirmed and took mail. **Do:** if needed, compare
`sessions.started_at` with a new limit in `src/config/auth.js`.

### A code of six digits can be guessed

Each code takes 3 wrong attempts, a user gets 10 codes a day and an address about 20 a day from other users (deleted
ones too; sends that run at the same moment may each pass the last place), all counted in the database: whoever runs
many accounts against one address still has dozens of guesses a day, each sent to that mailbox. **Do:** watch the
alerts of the rate limits and the mail volume to one address.

### SMS cost money

Any signed-in user may have a code texted to a number, and accounts are free: a flood of accounts spends the caps of
each (10 codes a user and 20 a number a day) many times over, and numbers of a premium range bill the app. What holds
it: `callingCodes` of `src/config/notification.js` (the countries texted, `380` by default; a bare `1` takes the
Caribbean too, `7` Kazakhstan with Russia) and `typeDailyLimits` of `src/config/verification.js` (1,000 SMS codes a
day for all users, then `429` for everyone and an alert; sends that run at the same moment may pass it by their number,
at most the pool connections of the API processes). **Do:** list only the countries you serve, keep Twilio's Geo
Permissions to them and its SMS Pumping Protection on, set the providers' usage alerts and `APP_RECAPTCHA_SECRET`.

### A captcha is a signal, not a wall

It is off without `APP_RECAPTCHA_SECRET`; a low score passes with an alert (without billing Google scores real people
0.3 too); a bot in a real browser gets real tokens. Past 10,000 checks a month across the Google organization without
billing, Google passes everyone, so the routes answer `502` until billing is on or the month ends. **Do:** set the
secret in production, keep the key's domain verification on, enable billing.

### A phone is an address, never a proof

A confirmed phone receives notices; it signs nobody in and recovers nothing (SIM swaps, recycled numbers), and two
accounts may hold one number. An XSS or a leaked Bearer token can confirm the attacker's number on an account, as it can
an email. The delivery state of a code (`delivered`, `undeliverable`) tells whoever sent it whether a stranger's
handset is on, within the caps above. Providers keep the text of each SMS, the code too. **Do:** never make a phone a
factor of sign-in without a step of its own.

### The link of a Telegram chat goes to whoever opens it

Whoever presses Start in the link of `POST /api/v1/users/me/telegram/link` first, within its 10 minutes, links their
chat and gets the account's notices there, security notices too; one who opens a stranger's link gives their chat to
that account until it is unlinked there or the chat sends `/stop`. The inbox and a confirmed email tell of each link,
and the chat a new one replaces is told unless it blocked the bot. **Do:** show the link to its user alone and open it
at once; never log or share it.

### A push is read on its way, and its token moves

FCM and APNs read the text of a push to an app, and a lock screen shows any push: the push of a template names no
contact and no text a user typed. An FCM token moves to whichever session registers it, so one who learns it sends the
pushes of their own account to that device, instead of the owner's, until its app starts again. One who learns the
endpoint of a browser can hold it with keys of their own while no session holds it: the browser gets no push until the
page subscribes anew on its `409 CONTACT_TAKEN`. **Do:** keep the push of a new template as bare as those of the core;
never log or share a token or an endpoint.

### A revoked token still spends its user's quota

The limiter checks the signature, not the session: a thief spends the user's quota until the token ends, 10 minutes
at most. **Do:** if abused, put the session id into the key.

### Unknown paths, preflights, foreign writes, unparsed bodies, files and webhooks are not limited

A `404`, an `OPTIONS`, a write from a foreign `Origin` and a Mini App sign-in or a native refresh whose body fails as
`400`, `413` or `415` (those routes count once the body is parsed) are answered before the limiter;
`GET /upload/<key>` and `POST /api/v1/webhooks/*` skip it. **Do:** limit them at the [proxy](#what-it-must-do).

### The image decoder runs in the process

sharp decodes images in the API and the worker, beside their secrets: the limits stop costly files, not an exploit.
**Do:** keep sharp current; decode untrusted images in bulk in a process without secrets.

### Database and Redis traffic is plain by default

MariaDB uses TLS only with `APP_DATABASE_CA`; Redis has no TLS; alert channels and `APP_S3_ENDPOINT` may be `http://`.
**Do:** keep both on a private network, set `APP_DATABASE_CA` across one you do not own, tunnel to a remote Redis, use
https for alerts and for S3 beyond a private network.

### An email a manager sets is trusted

`PATCH /api/v1/users/:id` stores `email` as confirmed, so a provider sign-in with that address joins that account;
listing the address in `APP_ADMIN_EMAILS` later gives that account full access. **Do:** grant `users:manage` only to
people you trust; check who holds an address before adding it to `APP_ADMIN_EMAILS`.

### Dev mode is never for a public network

`APP_MODE=dev` adds a sign-in as anyone, Swagger, open dev routes and error details, and drops the CSP. **Do:** run
`prod` everywhere but a developer's machine; keep a dev-mode staging server behind a network filter and off production
data: `npm run migrate:fresh` drops its database.

### XSS in your frontend acts as the user

A script cannot read the tokens, but sends any request with the cookies and passes the Origin check. **Do:** give the
frontend its own CSP, never insert users' text as HTML, audit its dependencies.

### The Origin check proves no frontend

A non-browser client sends any `Origin`, but without a victim's cookies; `POST /api/v1/log/error` passes its
text to the alert channels. **Do:** read a frontend report as a stranger's text, links included.

### Uploaded files are public by address

`GET /upload/<key>` needs no token; the UUIDv7 key cannot be guessed but tells the upload time. On S3 the address is
signed and ends within 7 days, but until then anyone who has it reads the file, and it shows the access key id. **Do:**
keep private documents out of the core's storage, which serves every key; serve them from a route that checks the
owner. Keep the bucket private, and give the app's key only `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and
`s3:ListBucket` on it.

### A new scope code may be held already

A code removed from `src/enums/scope.js` stays in `group_scopes` and tokens, and `<resource>:*` takes actions added
later. **Do:** remove or rename scopes by a migration that rewrites `group_scopes`; put an action that wildcard
holders must not get under a resource of its own.

## The edge proxy

The API speaks plain HTTP on `127.0.0.1:4173` (`0.0.0.0` in the image); nginx example:
[GUIDE](GUIDE.md#the-proxy-in-front).

### What it must do

- [ ] **End TLS** and set `APP_PROTOCOL=https`. The app sends HSTS (a year, subdomains): change it in
  `src/plugins/050.helmet.js` or replace it, never send two.
- [ ] **Be the only way in:** a client that reaches the API port from a private range can forge its address.
- [ ] **Name the client in `X-Forwarded-For` on every request**, appending behind another proxy: a request from a
  private address that names no client skips the limiter. The header is trusted from loopback, `10.0.0.0/8`,
  `172.16.0.0/12`, `192.168.0.0/16` and `fc00::/7` only (`TRUST_PROXY` in `src/app.js`): add the range of a proxy
  outside them, or all guests share its quota. An SSR server that calls the API is such a proxy.
- [ ] **Take response headers over 4 KB** (nginx: `proxy_buffer_size 8k` or more): a refresh sets an access token of up
  to 4000 bytes, and a `502` after its rotation ends the session.
- [ ] **Pass 12 MB bodies** to routes with files; buffer requests and cut slow clients: the app gives a request 2
  minutes.
- [ ] **Limit requests and connections by address:** unknown paths, `OPTIONS`, foreign writes, `/upload/` and
  `/api/v1/webhooks/` are limited nowhere else; a stream or a socket holds its connection for hours.
- [ ] **Pass a stream unbuffered, and wait for a stream or a socket longer than its 25 s heartbeat** (nginx honours
  the app's `X-Accel-Buffering: no`; `proxy_read_timeout` 60 s).
- [ ] **Forward a WebSocket upgrade** with `Upgrade` and `Connection` over HTTP/1.1: the app takes no WebSocket over
  HTTP/2 (RFC 8441).
- [ ] **Never repeat a request:** a second `POST /api/v1/auth/refresh` or `POST /api/v1/auth/token/refresh` ends the
  session as a theft (nginx: no `proxy_next_upstream non_idempotent`).
- [ ] **Leave the app's security and CORS headers alone:** a second `Access-Control-Allow-Origin` fails in the browser.
- [ ] **Keep `/health` inside:** it tells the state of the database, Redis and migrations.

## Secrets

Only `APP_*` variables, read by `initEnv()` of `src/config/env.js` from the process and `.env`. `.env`, `*.pem`,
`*.key`, `*.p8` and `*.cert` stay out of git and of the image. A wrong variable stops the start, named without its
value.

Secrets: `APP_JWT_*` (tokens the app accepts), `APP_DATABASE_PASSWORD`, `APP_REDIS_PASSWORD`,
`APP_CACHE_REDIS_PASSWORD`, `APP_S3_SECRET_ACCESS_KEY` (reads, writes and deletes every stored file),
`APP_OAUTH_<ID>_CLIENT_SECRET`, `APP_OAUTH_APPLE_PRIVATE_KEY` (signs as the site and every
app of its team: revoke the key in the Apple Developer account after a leak, make a new one and set it with its
`_KEY_ID`), `APP_SMTP_PASSWORD`, `APP_SMS_TWILIO_AUTH_TOKEN` (sends
SMS on the account's bill and signs its reports: a rotated token changes both, so promote Twilio's secondary token and
the env together), `APP_SMS_KYIVSTAR_CLIENT_SECRET`, `APP_TELEGRAM_BOT_TOKEN` (writes as the bot, derives the
secret of its webhook, so a new token needs `npm run telegram:webhook`, and [signs people in](#the-telegram-bot-token)),
`APP_PUSH_FCM_SERVICE_ACCOUNT` and `APP_PUSH_WEBPUSH_PRIVATE_KEY` ([push to every device](#push-keys)),
`APP_RECAPTCHA_SECRET` (spends the Google quota), `APP_ALERT_TELEGRAM_BOT_TOKEN`, `APP_ALERT_*_URL` (posting to the
alert channels) and `APP_LOG_API_KEY` (100 reports a minute instead of 20).

### JWT keys

Base64url, 32 characters or more: `npm run keygen` prints one. The access key mints tokens with any scopes: guard it
like an admin account. A `*_PREVIOUS` key only checks tokens.

To rotate, put the new key into `*_PREVIOUS` on every replica and roll out, then swap the two and roll out again; one
instance swaps at once. Drop `*_PREVIOUS` once the old tokens end: 10 minutes for the access key, 30 days for the
refresh key. Replace a leaked key without `*_PREVIOUS`: a new refresh key signs everyone out.

### The Telegram bot token

While the [Mini App sign-in](GUIDE.md#98-telegram-mini-app) is on, whoever holds `APP_TELEGRAM_BOT_TOKEN`, or the
Telegram account that owns the bot, forges `initData` for any Telegram id and signs in as anyone with a Telegram
identity, admins included; so does `APP_ALERT_TELEGRAM_BOT_TOKEN` when it is the same bot. Guard the token like the
`APP_JWT_*` keys, share it with no other tool, give alerts a bot of their own; `config.oauth.miniApp: null` keeps the
bot for notifications alone. After a leak, `/revoke` the token in @BotFather, set the new one, restart and run
`npm run telegram:webhook`; a session signed in with a forged `initData` outlives the token, so replace the refresh key
too ([JWT keys](#jwt-keys)).

### Push keys

`APP_PUSH_FCM_SERVICE_ACCOUNT` sends to every app of its Firebase project: give it a service account of its own with
`roles/firebasecloudmessaging.admin` alone, never the key of the Admin SDK, which reaches the whole project.
`APP_PUSH_WEBPUSH_PRIVATE_KEY` signs the pushes to every browser subscribed with its public key: a new key ends each of
those subscriptions at its next push, and each page subscribes again at its next load.

### What never reaches the logs

Logs and alerts never carry:

- the query and fragment of a URL, where OAuth codes ride;
- headers, `Cookie` and `Authorization` included, and bodies of requests and upstream calls; a frontend report goes by
  its named fields alone;
- the value of a key that `src/utils/sensitive.js` takes for a secret (`token`, `secret`, `key`, `pass`…), in errors
  and audit `meta` too;
- SQL values at `info`;
- the credentials, query values and named `secrets` of an upstream address, and the path and subdomains of one that
  came from outside, such as the picture of a provider: its site alone;
- a phone number, a chat id of Telegram, a push token or endpoint, or the text of a message: a provider's error names
  its HTTP status and code alone, a report its row, a push its device by id, the limiter a Telegram user by an HMAC of
  their id.

Alerts carry a request's method, path, address, user agent and ids.

Rules for your code:

- Log `log.error({ err }, 'message')`, data in the object: message text and child-logger bindings are not masked by key.
- Keep the level at `info` (`src/config/logger.js`): `debug` writes every SQL value.
- Name each secret of an upstream call in `secrets`.
- A tracer on the `mysql2:query` diagnostics channel sees SQL values: mask them.
- A secret an upstream echoes escaped (`\uXXXX`, HTML entities) reaches the error of `fetchJson()` unmasked.
