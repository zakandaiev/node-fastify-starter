# 21. Sign-in without passwords: OIDC providers and the Telegram Mini App

## Status

Accepted

## Context

People already have accounts at Google, at Telegram, at Apple or at the identity provider of their company, which
guard their credentials and, Telegram aside, confirm their email. A Telegram Mini App opens with `initData`, which
Telegram signs for the bot of the app.

## Decision

- There are no passwords: a person signs in through an OpenID Connect provider (the code flow with PKCE (S256), or with
  the nonce for a provider without PKCE, such as Apple), from a Mini App of the bot, or by the Sign in with Apple sheet
  of an app, whose code is exchanged as that app.
- A provider is one record of `src/config/oauth.js`, on when env gives `APP_OAUTH_<ID>_CLIENT_ID` and
  `APP_OAUTH_<ID>_CLIENT_SECRET` (Apple: its key in place of the secret); it gets `GET /api/v1/auth/<id>` and its
  `/callback`. Google, Telegram and Apple ship.
- `POST /api/v1/auth/telegram/mini-app` takes `initData` whose HMAC is keyed through `APP_TELEGRAM_BOT_TOKEN` and whose
  `auth_date` is under an hour old, and signs in to the `telegram` identity of that Telegram id, the one the OIDC
  sign-in of Telegram finds. It is on while the bot is set and `config.oauth.miniApp` is not `null`.
- Accounts merge by email only when both the provider and this backend have confirmed it, and a signed-in user links
  another provider with `?link=true`. An address of `APP_ADMIN_EMAILS` that a provider confirms joins the group `admin`.

## Consequences

- The backend stores no password and has no flow to reset one; the start warns when nobody can sign in.
- The bot token signs people in: whoever holds it signs in as anyone with a Telegram identity.
- Deleting a user revokes the refresh tokens of the providers that take a revocation (Apple), kept for that alone.
- With `APP_MODE=dev`, `POST /api/v1/auth/login-dev` signs in by an email, for requests from this machine only.
- [RECIPES.md](../RECIPES.md#add-an-oidc-provider) adds a provider.
