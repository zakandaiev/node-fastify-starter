import { withAccessToken } from '#core/http/access-token.js';
import { fetchUpstream, isSuccessStatus } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { toSiteUrl } from '#core/notification/link.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  hasErrorDetail,
  isRefusalByServer,
  ProviderRefusal,
  readErrorDetailCode,
} from '#core/notification/providers/failure.js';
import { assertPushSend } from '#core/notification/providers/push.js';
import {
  classifyTokenFailure,
  createTokenCaches,
  fetchProviderToken,
  isTokenFailure,
} from '#core/notification/providers/token.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import {
  convertStringToSeconds,
  nowUtc,
  readSecondsLeft,
  toUnixSeconds,
} from '#utils/date.js';
import { encodeUrlComponent } from '#utils/encoding.js';
import { JWT_ALGORITHM, signJwt } from '#utils/jwt.js';
import { compact } from '#utils/object.js';
import { isNonEmptyString, parseJsonObject } from '#utils/type.js';
import { toWebPushTopic } from '#utils/web-push.js';

const SERVICE = 'push-fcm';

// The token call is a service of its own: classify() tells its failures, which never carry the message, by the name.
const TOKEN_SERVICE = 'push-fcm-token';

const PROJECTS_PATH = '/projects/';
const SEND_PATH = '/messages:send';
const BEARER_SCHEME = 'Bearer';

// The service account trades an assertion it signs itself for a token (RFC 7523). Google refuses one that lives longer
// than an hour, and checks its aud against its own token endpoint whatever address the call goes to.
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const ASSERTION_AUDIENCE = 'https://oauth2.googleapis.com/token';
const ASSERTION_LIFE_SECONDS = convertStringToSeconds('1h');

// How long a push may wait for its device: FCM keeps one 28 days at most and refuses a longer android.ttl, and a push of
// no life is never kept for a device that is off.
export const FCM_TTL = Object.freeze({ min: '1s', max: '28d' });

const TTL_SECONDS = Object.freeze({ min: convertStringToSeconds(FCM_TTL.min), max: convertStringToSeconds(FCM_TTL.max) });

const ANDROID_PRIORITY = 'HIGH';
const WEB_PUSH_URGENCY = 'high';
const SECONDS_UNIT = 's';
const SECURE_PROTOCOL = 'https:';

const APNS_HEADER = Object.freeze({ COLLAPSE_ID: 'apns-collapse-id', EXPIRATION: 'apns-expiration' });
const WEB_PUSH_HEADER = Object.freeze({ TTL: 'TTL', URGENCY: 'Urgency', TOPIC: 'Topic' });

// FCM names its code in a detail of the error; a google.rpc.BadRequest beside it names a field of the message.
const FCM_ERROR_DETAIL = Object.freeze({ type: 'type.googleapis.com/google.firebase.fcm.v1.FcmError', key: 'errorCode' });
const BAD_REQUEST_TYPE = 'type.googleapis.com/google.rpc.BadRequest';

const FCM_CODE = Object.freeze({
  UNREGISTERED: 'UNREGISTERED',
  SENDER_ID_MISMATCH: 'SENDER_ID_MISMATCH',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  THIRD_PARTY_PERMISSION_DENIED: 'THIRD_PARTY_PERMISSION_DENIED',
});

// The device refused, and would refuse the same push again. Its app is gone or its token ended: routine. A token of
// another project or of a subscription made with other web push keys, or a text that is no token, is one a person may
// want to hear of.
const DEVICE_FAILURES = Object.freeze({
  [FCM_CODE.UNREGISTERED]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'unregistered', isRoutine: true }),
  [FCM_CODE.SENDER_ID_MISMATCH]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'sender-id-mismatch' }),
  [FCM_CODE.INVALID_ARGUMENT]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-token' }),
  [FCM_CODE.THIRD_PARTY_PERMISSION_DENIED]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'third-party-permission-denied' }),
});

// A token, the send, and both again after a 401 of the token.
const MAX_CALLS = 4;

const SEND_SIGNATURE = 'fcmProvider.send(message, recipient, { settings, config, notificationId, notificationType, expiresAt })';

// The assertion is signed at each fetch: Google refuses one whose iat is far off its own clock.
function signAssertion(settings) {
  const issuedAt = toUnixSeconds(nowUtc());

  return signJwt({
    iss: settings.clientEmail,
    scope: MESSAGING_SCOPE,
    aud: ASSERTION_AUDIENCE,
    iat: issuedAt,
    exp: issuedAt + ASSERTION_LIFE_SECONDS,
  }, { algorithm: JWT_ALGORITHM.RS256, key: settings.privateKey, keyId: settings.privateKeyId });
}

function fetchToken(settings, config) {
  const assertion = signAssertion(settings);

  return fetchProviderToken({
    provider: NOTIFICATION_PROVIDER.FCM,
    service: TOKEN_SERVICE,
    url: settings.tokenUrl,
    body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
    secrets: [assertion],
  }, config);
}

const readTokenCache = createTokenCaches(fetchToken);

// A 401 with a code of FCM refuses the APNs or web push key of the project (THIRD_PARTY_AUTH_ERROR), not the token: a
// fresh token would be refused again, and would drop the one every other send shares.
function isTokenRefused(answer) {
  return answer.status === HTTP_STATUS.UNAUTHORIZED && !hasErrorDetail(parseJsonObject(answer.text), FCM_ERROR_DETAIL.type);
}

// FCM opens a link of a web push only over https.
function readWebOptions(url) {
  return url !== null && new URL(url).protocol === SECURE_PROTOCOL
    ? { link: url }
    : null;
}

// The id of the notification tags the push on every platform: a retry of its row replaces the push a device may show
// already.
function writeMessage(message, recipient, { notificationId, notificationType, expiresAt }) {
  const now = nowUtc();
  const ttl = readSecondsLeft(expiresAt, TTL_SECONDS, now);
  const url = isNonEmptyString(message.url)
    ? toSiteUrl(message.url)
    : null;

  return {
    token: recipient.token,
    notification: { title: message.title, body: message.body },
    data: compact({ type: notificationType, url }),
    android: {
      priority: ANDROID_PRIORITY,
      ttl: `${ttl}${SECONDS_UNIT}`,
      notification: { tag: notificationId },
    },
    apns: {
      headers: {
        [APNS_HEADER.COLLAPSE_ID]: notificationId,
        [APNS_HEADER.EXPIRATION]: String(toUnixSeconds(now) + ttl),
      },
    },
    webpush: compact({
      headers: {
        [WEB_PUSH_HEADER.TTL]: String(ttl),
        [WEB_PUSH_HEADER.URGENCY]: WEB_PUSH_URGENCY,
        [WEB_PUSH_HEADER.TOPIC]: toWebPushTopic(notificationId),
      },
      notification: { tag: notificationId },
      fcm_options: readWebOptions(url),
    }),
  };
}

function postMessage(token, body, { settings, config }) {
  return fetchUpstream(`${settings.apiUrl}${PROJECTS_PATH}${encodeUrlComponent(settings.projectId)}${SEND_PATH}`, {
    service: SERVICE,
    method: HTTP_METHOD.POST,
    headers: {
      [HEADER.AUTHORIZATION]: `${BEARER_SCHEME} ${token}`,
      [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
    },
    json: body,
    timeout: config.notification.channelTimeout,
    secrets: [token],
  });
}

// What FCM refused is read here, where its answer is at hand: the code its FcmError names, and whether a BadRequest
// names a field of the message. Its text, which may quote the message, goes no further.
function toRefusal(status, answer) {
  const refusal = new ProviderRefusal({
    provider: NOTIFICATION_PROVIDER.FCM,
    status,
    providerCode: readErrorDetailCode(answer, FCM_ERROR_DETAIL),
  });

  return Object.assign(refusal, { isBadRequest: hasErrorDetail(answer, BAD_REQUEST_TYPE) });
}

async function send(message, recipient, context) {
  assertPushSend(SEND_SIGNATURE, 'token', recipient, context);

  const { settings, config } = context;
  const body = { message: writeMessage(message, recipient, context) };
  const answer = await withAccessToken(
    readTokenCache(settings, config),
    (token) => postMessage(token, body, { settings, config }),
    { isTokenRefused },
  );
  const parsed = parseJsonObject(answer.text);

  if (!isSuccessStatus(answer.status)) {
    throw toRefusal(answer.status, parsed);
  }

  return { providerMessageId: isNonEmptyString(parsed?.name) ? parsed.name : null };
}

// An INVALID_ARGUMENT is the token's only while no BadRequest names a field of the message, as Google's examples show it.
function readDeviceFailure(refusal) {
  const { providerCode } = refusal;
  const isMessageFault = providerCode === FCM_CODE.INVALID_ARGUMENT && refusal.isBadRequest;

  return Object.hasOwn(DEVICE_FAILURES, providerCode) && !isMessageFault
    ? { ...DEVICE_FAILURES[providerCode] }
    : null;
}

// The code of FCM comes before the status: a 404 or a 400 without one may come from a wrong path or a proxy and never
// costs a device its subscription, and a 401 with one refuses a key of APNs or of web push, not the credentials.
function classifyRefusal(refusal) {
  const deviceFailure = readDeviceFailure(refusal);

  if (deviceFailure !== null) {
    return deviceFailure;
  }

  return isRefusalByServer(refusal)
    ? classifyServerRefusal(refusal)
    : classifyAppRefusal(refusal, { isCodeFirst: true });
}

function classify(error) {
  if (isTokenFailure(error, TOKEN_SERVICE)) {
    return classifyTokenFailure(error);
  }

  return error instanceof ProviderRefusal
    ? classifyRefusal(error)
    : classifyWayFailure(error);
}

// No webhook: FCM reports no delivery to the app.
export const fcmProvider = Object.freeze({
  id: NOTIFICATION_PROVIDER.FCM,
  channel: NOTIFICATION_CHANNEL.PUSH,
  callingCodes: null,
  maxCalls: MAX_CALLS,
  send,
  classify,
});
