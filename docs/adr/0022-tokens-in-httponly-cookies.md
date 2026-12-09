# 22. Tokens in httpOnly cookies, Bearer for access

## Status

Accepted

## Context

A token the page can read, any script on the page can send away; curl, Swagger and tests still need a header.

## Decision

- The access token, a JWT (HS256) with `sub`, `sid` and `scopes`, lives 10 minutes and rides in the httpOnly cookie
  `accessToken` or in `Authorization: Bearer`, which wins.
- A browser's refresh token rides only in the httpOnly cookie `refreshToken` (`path=/api/v1/auth/refresh`), lives 30
  days from its last use and 90 days from the sign-in at most, and is replaced at every use; the database keeps only
  its SHA-256.
- A [native app](../GUIDE.md#99-native-apps) exchanges a one-time code of its deep link for the pair in a JSON body and
  refreshes through the body of its own route; no token rides in a URL. An API key rides in `Authorization: Bearer`
  too, on the routes that take one.
- Cookies are `SameSite=Lax`, as a sign-in comes back from its provider by a navigation, and `Secure` with `https`. A
  provider that posts its answer cross-site (Apple) has its POST sent on to the GET of the callback, where they ride.
  `plugins/110.origin-check.js` closes CSRF: a write with an `Origin` (or `Referer`) not allowed is `403 ORIGIN_ERROR`.
- A WebSocket upgrade passes the same Origin check, and a socket signs in as a request does, by the cookie of its
  upgrade (a server by `Authorization`), never by a token in its URL or a subprotocol.

## Consequences

- No script of the page can read a token, so the frontend lives on the same site as the API and reads the markers
  `hasSession` and `hasAccess`, which hold no secret; for a frontend on another host of that site, the markers carry
  the domain both hosts share.
- The scopes ride in the access token, capped at 4000 bytes (`config.auth.accessTokenMaxBytes`).
- [SECURITY.md](../SECURITY.md) tells what the cookies and the origin check do not cover.
