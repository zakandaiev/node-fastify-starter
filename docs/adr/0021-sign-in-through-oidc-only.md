# 21. Sign-in through OIDC providers only

## Status

Accepted

## Context

People already have accounts at Google, at Telegram or at the identity provider of their company, which guard their
credentials and, Telegram aside, confirm their email.

## Decision

- There are no passwords: a person signs in through an OpenID Connect provider, with the code flow and PKCE (S256).
- A provider is one record of `src/config/oauth.js`, on when env gives `APP_OAUTH_<ID>_CLIENT_ID` and
  `APP_OAUTH_<ID>_CLIENT_SECRET`; it gets `GET /api/v1/auth/<id>` and its `/callback`. Google and Telegram ship.
- Accounts merge by email only when both the provider and this backend have confirmed it, and a signed-in user links
  another provider with `?link=true`. An address of `APP_ADMIN_EMAILS` that a provider confirms joins the group `admin`.

## Consequences

- The backend stores no password and has no flow to reset one; the start warns when nobody can sign in.
- With `APP_MODE=dev`, `POST /api/v1/auth/login-dev` signs in by an email, for requests from this machine only.
- [RECIPES.md](../RECIPES.md#add-an-oidc-provider) adds a provider.
