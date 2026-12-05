import { createAccessTokenCache, withAccessToken } from '#core/http/access-token.js';
import { fetchExternal } from '#core/http/external.js';
import { findUpstreamError } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { toSiteUrl } from '#core/notification/link.js';
import {
  classifyServerRefusal,
  classifyWayFailure,
  isRefusalByServer,
  PROVIDER_FAILURE_REASON,
  toCodeReason,
} from '#core/notification/providers/failure.js';
import { assertPushSend } from '#core/notification/providers/push.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import {
  addToDate,
  convertStringToMs,
  isExpired,
  nowUtc,
  readSecondsLeft,
  toUnixSeconds,
} from '#utils/date.js';
import { JWT_ALGORITHM, signJwt } from '#utils/jwt.js';
import { readLru, writeLru } from '#utils/lru.js';
import { isNonEmptyString } from '#utils/type.js';
import {
  createVapidSigningKey,
  encryptWebPushPayload,
  isWebPushEndpoint,
  toVapidKeyHash,
  toWebPushTopic,
  VAPID_TOKEN_RENEWAL_AGE,
  WEB_PUSH_CONTENT_ENCODING,
} from '#utils/web-push.js';

const SERVICE = 'push-webpush';

const VAPID_SCHEME = 'vapid';
const URGENCY = 'high';

// The TTL of RFC 8030 in whole seconds: Apple refuses one that is not positive, and a push service reads 31 bits of it
// at least.
const TTL_SECONDS = Object.freeze({ min: 1, max: 2 ** 31 - 1 });

// The send, and once more with a token signed again after a refusal.
const MAX_CALLS = 2;

const SEND_SIGNATURE = 'webPushProvider.send(message, recipient, { settings, config, notificationId, notificationType, expiresAt })';

const GONE = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'gone', isRoutine: true });
const VAPID_REFUSED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'vapid' });
const KEY_CHANGED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'key-changed', isRoutine: true });
const OFF_LIST = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'host' });
const UNRESOLVED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'unresolved' });

// The lookup of a name no resolver knows; one a resolver could not answer for now (EAI_AGAIN) is tried again.
const UNRESOLVED_CODE = 'ENOTFOUND';

const TOKEN_REFUSAL_STATUSES = Object.freeze([HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.FORBIDDEN]);

// A push service ends a subscription with 404 (RFC 8030) or 410, and refuses the token of one made for another key with
// 401 or 403 (RFC 8292) even once signed again. Any user may hold such a subscription or name a path its push service
// refuses with another status below 500: it goes, with a warning. A push too large is the app's; WNS throttles with 406.
const STATUS_FAILURES = Object.freeze({
  [HTTP_STATUS.NOT_FOUND]: GONE,
  [HTTP_STATUS.GONE]: GONE,
  [HTTP_STATUS.UNAUTHORIZED]: VAPID_REFUSED,
  [HTTP_STATUS.FORBIDDEN]: VAPID_REFUSED,
  [HTTP_STATUS.NOT_ACCEPTABLE]: Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: PROVIDER_FAILURE_REASON.RATE_LIMITED }),
  [HTTP_STATUS.PAYLOAD_TOO_LARGE]: Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'too-large' }),
});

const ENDPOINT_FAILURES = Object.freeze({
  [UPSTREAM_FAILURE.REFUSED_HOST]: OFF_LIST,
  [UPSTREAM_FAILURE.TOO_MANY_REDIRECTS]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: PROVIDER_FAILURE_REASON.REDIRECT }),
});

// The app sends nothing to a subscription its push service would refuse for good: one made for a key the app no longer
// signs with, or an endpoint off the push services the app sends to.
class SubscriptionRefusal extends Error {
  constructor(failure) {
    super(`${NOTIFICATION_PROVIDER.WEBPUSH} refused the subscription before any call: ${failure.reason}`);
    this.name = 'SubscriptionRefusal';
    this.failure = failure;
  }
}

// A token for each push service an endpoint names, its aud, kept for each set of settings: a user may name any subdomain
// of a push service, so the one sent to longest ago gives way once tokenCacheSize are kept.
const tokenCaches = new WeakMap();

function signToken(audience, latest, settings) {
  const signedAt = nowUtc();
  const token = signJwt({
    aud: audience,
    exp: toUnixSeconds(addToDate(signedAt, settings.tokenTtl)),
    sub: settings.subject,
  }, { algorithm: JWT_ALGORITHM.ES256, key: createVapidSigningKey(settings.privateKey) });

  Object.assign(latest, { token, signedAt });

  return { token, expiresInMs: convertStringToMs(settings.tokenTtl) };
}

function createAudienceTokens(audience, { settings, config }) {
  const latest = { token: null, signedAt: null };
  const cache = createAccessTokenCache(() => signToken(audience, latest, settings), {
    refreshMarginMs: convertStringToMs(config.notification.tokenRefreshMargin),
  });

  return Object.freeze({ cache, latest });
}

function readAudienceCaches(settings) {
  if (!tokenCaches.has(settings)) {
    tokenCaches.set(settings, new Map());
  }

  return tokenCaches.get(settings);
}

// The cache of a push service no push went to for the life of a token goes: the token it holds has ended.
function readAudienceTokens(audience, { settings, config }) {
  const caches = readAudienceCaches(settings);
  const now = performance.now();
  const tokens = readLru(caches, audience, now) ?? createAudienceTokens(audience, { settings, config });

  writeLru(caches, audience, tokens, { until: now + convertStringToMs(settings.tokenTtl), maxEntries: settings.tokenCacheSize });

  return tokens;
}

function writePayload(message, { notificationId, notificationType }) {
  return JSON.stringify({
    tag: notificationId,
    type: notificationType,
    title: message.title,
    body: message.body,
    url: isNonEmptyString(message.url)
      ? toSiteUrl(message.url)
      : null,
  });
}

// The id of the notification is the Topic of the push: a retry of its row replaces the push a push service holds yet.
function writeHeaders(token, { settings, notificationId, expiresAt }) {
  return {
    [HEADER.TTL]: String(readSecondsLeft(expiresAt, TTL_SECONDS)),
    [HEADER.URGENCY]: URGENCY,
    [HEADER.TOPIC]: toWebPushTopic(notificationId),
    [HEADER.CONTENT_ENCODING]: WEB_PUSH_CONTENT_ENCODING,
    [HEADER.CONTENT_TYPE]: MEDIA_TYPE.OCTET_STREAM,
    [HEADER.AUTHORIZATION]: `${VAPID_SCHEME} t=${token}, k=${settings.publicKey}`,
  };
}

// A push service judges the exp of a token by its own clock, which the life of the cache never reads: a host that slept
// or whose clock is behind sends a token that has ended. A refusal of the latest token is the subscription's within
// an hour of its signing; an earlier token was replaced by a send at the same time, and its retry signs nothing.
function isTokenRefused({ token, error }, latest) {
  const upstreamError = findUpstreamError(error);

  return upstreamError?.reason === UPSTREAM_FAILURE.STATUS
    && TOKEN_REFUSAL_STATUSES.includes(upstreamError.status)
    && (token !== latest.token || isExpired(latest.signedAt, VAPID_TOKEN_RENEWAL_AGE));
}

// fetchExternal() throws at any status but a 2xx, and withAccessToken() judges what the call resolves with.
async function postPush(token, body, recipient, context) {
  const { settings, config } = context;

  try {
    await fetchExternal(recipient.token, {
      service: SERVICE,
      method: HTTP_METHOD.POST,
      headers: writeHeaders(token, context),
      body,
      allowedHosts: settings.allowedHosts,
      maxRedirects: 0,
      timeout: config.notification.channelTimeout,
    });

    return { token, error: null };
  } catch (error) {
    return { token, error };
  }
}

async function send(message, recipient, context) {
  assertPushSend(SEND_SIGNATURE, 'endpoint', recipient, context);

  const { settings } = context;

  if (recipient.vapidKeyHash !== toVapidKeyHash(settings.publicKey)) {
    throw new SubscriptionRefusal(KEY_CHANGED);
  }

  if (!isWebPushEndpoint(recipient.token, settings.allowedHosts)) {
    throw new SubscriptionRefusal(OFF_LIST);
  }

  const body = encryptWebPushPayload(writePayload(message, context), recipient);
  const tokens = readAudienceTokens(new URL(recipient.token).origin, context);
  const { error } = await withAccessToken(
    tokens.cache,
    (token) => postPush(token, body, recipient, context),
    { isTokenRefused: (answer) => isTokenRefused(answer, tokens.latest) },
  );

  if (error !== null) {
    throw error;
  }

  return { providerMessageId: null };
}

function classifyStatus(status) {
  if (Object.hasOwn(STATUS_FAILURES, status)) {
    return { ...STATUS_FAILURES[status] };
  }

  const refusal = { status };

  return isRefusalByServer(refusal)
    ? classifyServerRefusal(refusal)
    : { kind: CHANNEL_FAILURE.PERMANENT, reason: toCodeReason(status) };
}

// What a user may name fails as the endpoint's, not as the app's: a host off the allow-list, as the endpoint rule refuses
// it, a host no resolver knows, a resolver that filters a push service out among them, and a redirect. A TLS that fails
// is the app's: a host of the list that resolves is a push service.
function classify(error) {
  if (error instanceof SubscriptionRefusal) {
    return { ...error.failure };
  }

  const upstreamError = findUpstreamError(error);

  if (upstreamError?.reason === UPSTREAM_FAILURE.STATUS) {
    return classifyStatus(upstreamError.status);
  }

  if (upstreamError?.reason === UPSTREAM_FAILURE.NETWORK && upstreamError.code === UNRESOLVED_CODE) {
    return { ...UNRESOLVED };
  }

  return upstreamError !== null && Object.hasOwn(ENDPOINT_FAILURES, upstreamError.reason)
    ? { ...ENDPOINT_FAILURES[upstreamError.reason] }
    : classifyWayFailure(error);
}

// No webhook: a push service reports no delivery to the app.
export const webPushProvider = Object.freeze({
  id: NOTIFICATION_PROVIDER.WEBPUSH,
  channel: NOTIFICATION_CHANNEL.PUSH,
  callingCodes: null,
  maxCalls: MAX_CALLS,
  send,
  classify,
});
