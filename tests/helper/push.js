import { createHttpConfig } from '#config/http.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createSmsReceiver } from '#root/tests/helper/sms.js';
import { nowUtc, toUnixSeconds } from '#utils/date.js';
import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { compact } from '#utils/object.js';
import { parseJsonObject } from '#utils/type.js';
import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from 'node:crypto';

const RSA_MODULUS_BITS = 2048;
const PEM_KEYS = Object.freeze({
  privateKeyEncoding: Object.freeze({ type: 'pkcs8', format: 'pem' }),
  publicKeyEncoding: Object.freeze({ type: 'spki', format: 'pem' }),
});

const CURVE = 'prime256v1';
const JWK_FORMAT = 'jwk';
const UNCOMPRESSED_POINT = Buffer.of(0x04);
const WEB_PUSH_AUTH_BYTES = 16;

// The value of APP_PUSH_FCM_SERVICE_ACCOUNT for the fields of a key file, as "npm run keygen -- --fcm" writes it. A field
// set to null is left out.
export function toServiceAccountEnvValue(fields) {
  return encodeBase64Url(JSON.stringify(compact(fields)));
}

// Never a real account: its key is made at each run, and is never committed. The fields are those of the key file the
// console of Google Cloud gives, the private key in PKCS#8.
function createServiceAccount() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: RSA_MODULUS_BITS, ...PEM_KEYS });
  const fields = Object.freeze({
    type: 'service_account',
    project_id: 'nfs-test-project',
    private_key_id: '0123456789abcdef0123456789abcdef01234567',
    private_key: privateKey,
    client_email: 'fcm-sender@nfs-test-project.iam.gserviceaccount.com',
    client_id: '109876543210987654321',
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  });

  return Object.freeze({ fields, publicKey });
}

export const FCM_SERVICE_ACCOUNT = createServiceAccount();

export const FCM_TEST_ENV = Object.freeze({
  APP_PUSH_FCM_SERVICE_ACCOUNT: toServiceAccountEnvValue(FCM_SERVICE_ACCOUNT.fields),
});

// A key of P-256, made at each run and never committed: its d and its uncompressed public point, both in base64url.
function createP256Key() {
  const { d, x, y } = generateKeyPairSync('ec', { namedCurve: CURVE }).privateKey.export({ format: JWK_FORMAT });

  return Object.freeze({
    privateKey: d,
    publicKey: encodeBase64Url(Buffer.concat([UNCOMPRESSED_POINT, decodeBase64Url(x), decodeBase64Url(y)])),
  });
}

export const WEB_PUSH_KEYS = createP256Key();

export const WEB_PUSH_TEST_ENV = Object.freeze({
  APP_PUSH_WEBPUSH_PRIVATE_KEY: WEB_PUSH_KEYS.privateKey,
});

// A browser of the tests: the keys of its subscription, as PushSubscription.toJSON() gives them, and the private key that
// reads what is encrypted to them.
export function createWebPushSubscriber() {
  const { privateKey, publicKey } = createP256Key();

  return Object.freeze({ privateKey, p256dh: publicKey, auth: encodeBase64Url(randomBytes(WEB_PUSH_AUTH_BYTES)) });
}

const SALT_BYTES = 16;
const RECORD_SIZE_AT = 16;
const KEY_ID_LENGTH_AT = 20;
const HEADER_BYTES = 21;
const TAG_BYTES = 16;
const CONTENT_KEY_BYTES = 16;
const NONCE_BYTES = 12;
const LAST_RECORD_DELIMITER = 0x02;
const CIPHER = 'aes-128-gcm';
const HMAC_DIGEST = 'sha256';
const FIRST_BLOCK = Buffer.of(0x01);
const KEY_INFO = Buffer.from('WebPush: info\0');
const CONTENT_KEY_INFO = Buffer.from('Content-Encoding: aes128gcm\0');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0');

function hmacOf(key, ...parts) {
  return createHmac(HMAC_DIGEST, key).update(Buffer.concat(parts)).digest();
}

// What a browser reads of a push, by the steps of RFC 8291 written with HMAC as the RFC writes them, apart from the code
// under test: the header, and the plaintext once the tag holds and the record ends in the delimiter of the last one.
export function decryptWebPushPayload(body, { privateKey, auth }) {
  const salt = body.subarray(0, SALT_BYTES);
  const senderKey = body.subarray(HEADER_BYTES, HEADER_BYTES + body.readUInt8(KEY_ID_LENGTH_AT));
  const receiver = createECDH(CURVE).setPrivateKey(decodeBase64Url(privateKey));
  const keyPrk = hmacOf(decodeBase64Url(auth), receiver.computeSecret(senderKey));
  const prk = hmacOf(salt, hmacOf(keyPrk, KEY_INFO, receiver.getPublicKey(), senderKey, FIRST_BLOCK));
  const contentKey = hmacOf(prk, CONTENT_KEY_INFO, FIRST_BLOCK).subarray(0, CONTENT_KEY_BYTES);
  const decipher = createDecipheriv(CIPHER, contentKey, hmacOf(prk, NONCE_INFO, FIRST_BLOCK).subarray(0, NONCE_BYTES));

  decipher.setAuthTag(body.subarray(-TAG_BYTES));

  const record = Buffer.concat([decipher.update(body.subarray(HEADER_BYTES + senderKey.length, -TAG_BYTES)), decipher.final()]);

  if (record.at(-1) !== LAST_RECORD_DELIMITER) {
    throw new Error('The record does not end in the delimiter of the last record, 0x02');
  }

  return {
    salt: encodeBase64Url(salt),
    recordSize: body.readUInt32BE(RECORD_SIZE_AT),
    senderKey: encodeBase64Url(senderKey),
    plaintext: record.subarray(0, -1),
  };
}

// The paths the receiver answers, as the provider builds them from the addresses readPushSection() gives.
export const FCM_PATH = Object.freeze({
  TOKEN: '/fcm/token',
  SEND: `/fcm/v1/projects/${FCM_SERVICE_ACCOUNT.fields.project_id}/messages:send`,
});

// Web Push sends to the endpoint of each subscription: the host of the receiver is the one push service of the tests.
const PROVIDER_URLS = Object.freeze({
  [NOTIFICATION_PROVIDER.FCM]: (url) => ({ tokenUrl: `${url}${FCM_PATH.TOKEN}`, apiUrl: `${url}/fcm/v1` }),
  [NOTIFICATION_PROVIDER.WEBPUSH]: (url) => ({ allowedHosts: [new URL(url).hostname] }),
});

// What Google checks of the assertion a service account trades for a token, written here apart from the code under test.
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';
const GRANT_FIELDS = Object.freeze(['assertion', 'grant_type']);
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_AUDIENCE = 'https://oauth2.googleapis.com/token';
const ASSERTION_MAX_LIFE_SECONDS = 3600;
const ASSERTION_HEADER = Object.freeze({ alg: 'RS256', typ: 'JWT' });
const ASSERTION_PART_COUNT = 3;
const PART_SEPARATOR = '.';
const SIGNATURE_DIGEST = 'sha256';
const UTF8 = 'utf8';

const FCM_TOKEN_LIFE_SECONDS = 3599;
const FCM_ERROR_TYPE = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';
const BAD_REQUEST_TYPE = 'type.googleapis.com/google.rpc.BadRequest';

function decodePart(part) {
  const bytes = decodeBase64Url(part);

  return bytes === null
    ? null
    : parseJsonObject(bytes.toString(UTF8));
}

function isSignedBy(parts, publicKey) {
  const signature = decodeBase64Url(parts[2]);

  try {
    return signature !== null && verify(SIGNATURE_DIGEST, Buffer.from(parts.slice(0, 2).join(PART_SEPARATOR)), publicKey, signature);
  } catch {
    return false;
  }
}

function isShortLived(claims) {
  return Number.isInteger(claims?.iat)
    && Number.isInteger(claims?.exp)
    && claims.exp > claims.iat
    && claims.exp - claims.iat <= ASSERTION_MAX_LIFE_SECONDS;
}

function isGrantForm(request) {
  const contentType = request.headers['content-type'] ?? '';
  const fields = contentType.startsWith(FORM_MEDIA_TYPE)
    ? Object.keys(request.body).sort()
    : [];

  return fields.join() === GRANT_FIELDS.join() && request.body.grant_type === JWT_BEARER_GRANT;
}

// The checks of a token request that failed, by name, and the header and the claims of its assertion: a form of the
// JWT-bearer grant alone, an RS256 signature of the key of the account, the kid of that key, and claims of the scope of
// FCM for its token endpoint that live an hour at most.
export function readFcmAssertion(request, account = FCM_SERVICE_ACCOUNT) {
  const assertion = isGrantForm(request)
    ? request.body.assertion
    : '';
  const parts = assertion.split(PART_SEPARATOR);
  const [header, claims] = parts.length === ASSERTION_PART_COUNT
    ? parts.slice(0, 2).map((part) => decodePart(part))
    : [null, null];
  const checks = {
    form: isGrantForm(request),
    signature: parts.length === ASSERTION_PART_COUNT && isSignedBy(parts, account.publicKey),
    header: header?.alg === ASSERTION_HEADER.alg && header?.typ === ASSERTION_HEADER.typ && header?.kid === account.fields.private_key_id,
    issuer: claims?.iss === account.fields.client_email,
    scope: claims?.scope === MESSAGING_SCOPE,
    audience: claims?.aud === TOKEN_AUDIENCE,
    life: isShortLived(claims),
  };

  return { header, claims, failed: Object.keys(checks).filter((name) => !checks[name]) };
}

// An answer of the token endpoint: fcm-token-1, fcm-token-2 and so on, one for each grant it takes, or the refusal Google gives
// an assertion it does not take.
function createTokenIssuer(account) {
  const counter = { issued: 0 };

  function issueToken(request) {
    const { failed } = readFcmAssertion(request, account);

    if (failed.length > 0) {
      return { status: 400, body: { error: 'invalid_grant', error_description: `The receiver refused the assertion: ${failed.join(', ')}` } };
    }

    counter.issued += 1;

    return { status: 200, body: { access_token: `fcm-token-${counter.issued}`, expires_in: FCM_TOKEN_LIFE_SECONDS, token_type: 'Bearer' } };
  }

  return issueToken;
}

// The name FCM gives a message it took.
export function toFcmMessageName(count) {
  return `projects/${FCM_SERVICE_ACCOUNT.fields.project_id}/messages/0:${count}%31bd1c9631bd1c96`;
}

function createSendAnswer() {
  const counter = { sent: 0 };

  function takeMessage() {
    counter.sent += 1;

    return { status: 200, body: { name: toFcmMessageName(counter.sent) } };
  }

  return takeMessage;
}

// A refusal as FCM writes it (AIP-193): the status twice, as a number and as a google.rpc.Code, and the details.
export function refuseFcmCall(status, rpcStatus, message, details) {
  return {
    status,
    body: {
      error: compact({
        code: status,
        message,
        status: rpcStatus,
        details,
      }),
    },
  };
}

function fcmErrorOf(errorCode) {
  return { '@type': FCM_ERROR_TYPE, errorCode };
}

const DATA_VIOLATION = Object.freeze({
  '@type': BAD_REQUEST_TYPE,
  fieldViolations: [{ field: 'message.data[0].value', description: "Invalid value at 'message.data[0].value' (TYPE_STRING), 12" }],
});

// The refusals of FCM the tests send, each with the status and the FcmError its table of error codes gives it, and the
// bodies its documentation quotes; a 404 without an FcmError is one of a wrong path or a proxy.
export const FCM_REFUSALS = Object.freeze({
  UNREGISTERED: refuseFcmCall(404, 'NOT_FOUND', 'Requested entity was not found.', [fcmErrorOf('UNREGISTERED')]),
  INVALID_TOKEN: refuseFcmCall(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token', [fcmErrorOf('INVALID_ARGUMENT')]),
  INVALID_DATA: refuseFcmCall(400, 'INVALID_ARGUMENT', "Invalid value at 'message.data[0].value' (TYPE_STRING), 12", [DATA_VIOLATION]),
  INVALID_DATA_CODED: refuseFcmCall(400, 'INVALID_ARGUMENT', "Invalid value at 'message.data[0].value' (TYPE_STRING), 12", [fcmErrorOf('INVALID_ARGUMENT'), DATA_VIOLATION]),
  SENDER_ID_MISMATCH: refuseFcmCall(403, 'PERMISSION_DENIED', 'SenderId mismatch', [fcmErrorOf('SENDER_ID_MISMATCH')]),
  THIRD_PARTY_AUTH_ERROR: refuseFcmCall(401, 'UNAUTHENTICATED', 'Auth error from APNS or Web Push Service', [fcmErrorOf('THIRD_PARTY_AUTH_ERROR')]),
  THIRD_PARTY_PERMISSION_DENIED: refuseFcmCall(403, 'PERMISSION_DENIED', 'The web push service refused the message', [fcmErrorOf('THIRD_PARTY_PERMISSION_DENIED')]),
  PERMISSION_DENIED: refuseFcmCall(403, 'PERMISSION_DENIED', "Permission 'cloudmessaging.messages.create' denied on resource '//cloudresourcemanager.googleapis.com/projects/nfs-test-project' (or it may not exist)."),
  UNAUTHENTICATED: refuseFcmCall(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.'),
  QUOTA_EXCEEDED: refuseFcmCall(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded for quota metric', [fcmErrorOf('QUOTA_EXCEEDED')]),
  UNAVAILABLE: refuseFcmCall(503, 'UNAVAILABLE', 'The service is currently unavailable.', [fcmErrorOf('UNAVAILABLE')]),
  INTERNAL: refuseFcmCall(500, 'INTERNAL', 'Internal error encountered.', [fcmErrorOf('INTERNAL')]),
  NOT_FOUND: refuseFcmCall(404, 'NOT_FOUND', 'Requested entity was not found.'),
  BARE_NOT_FOUND: Object.freeze({ status: 404 }),
});

// The refusals of the token endpoint the tests send, as the documentation of Google words them.
export const FCM_TOKEN_REFUSALS = Object.freeze({
  INVALID_SIGNATURE: Object.freeze({ status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }),
  INVALID_TIME: Object.freeze({
    status: 400,
    body: { error: 'invalid_grant', error_description: 'Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.' },
  }),
  INVALID_CLIENT: Object.freeze({ status: 401, body: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } }),
  UNAVAILABLE: Object.freeze({ status: 503, body: { error: 'temporarily_unavailable' } }),
});

// A local FCM and its token endpoint, so that no test sends a push: the receiver of the SMS providers records the calls.
// What a test does not answer gets a token for an assertion the receiver takes, and the send takes the message.
export async function createFcmReceiver(t, respond = () => null, { account = FCM_SERVICE_ACCOUNT } = {}) {
  const issueToken = createTokenIssuer(account);
  const takeMessage = createSendAnswer();

  function answerByDefault(request) {
    if (request.path === FCM_PATH.TOKEN) {
      return issueToken(request);
    }

    return request.path === FCM_PATH.SEND
      ? takeMessage()
      : null;
  }

  const receiver = await createSmsReceiver(t, async (request) => (await respond(request)) ?? answerByDefault(request));

  return {
    ...receiver,
    findTokenCalls: () => receiver.findRequests(FCM_PATH.TOKEN),
    findSends: () => receiver.findRequests(FCM_PATH.SEND),
  };
}

// The push section of a config whose providers of the env point at the receiver: createTestConfig() merges it over the
// notification section of the tests.
export function readPushSection(receiver, { env = FCM_TEST_ENV, ...push } = {}) {
  const base = createTestConfig({ env }).notification.push;
  const providers = Object.fromEntries(Object.entries(base.providers).map(([id, settings]) => [
    id,
    settings === null
      ? null
      : { ...settings, ...PROVIDER_URLS[id](receiver.url) },
  ]));

  return { ...base, providers, ...push };
}

// The http section of a config whose fetches of an address from outside reach the receivers of the tests on 127.0.0.1:
// the push services of the browsers are public hosts.
export const WEB_PUSH_HTTP_SECTION = Object.freeze({
  external: Object.freeze({ ...createHttpConfig().external, allowedPrivateNetworks: Object.freeze(['127.0.0.1/32']) }),
});

// The path of the endpoints the receiver of Web Push takes pushes at.
export const WEB_PUSH_PATH = '/webpush/';

const ENDPOINT_TOKEN_BYTES = 32;

// A push service of the tests: what a test does not answer it takes, 201 with the address of the message, as RFC 8030
// answers. The bytes of each push are recorded as they came.
export async function createWebPushReceiver(t, respond = () => null) {
  const counter = { taken: 0 };

  function takePush() {
    counter.taken += 1;

    return { status: 201, headers: { location: `/webpush-messages/${counter.taken}` } };
  }

  const receiver = await createSmsReceiver(t, async (request) => (await respond(request)) ?? takePush());

  return {
    ...receiver,
    origin: new URL(receiver.url).origin,
    findPushes: () => receiver.requests.filter((request) => request.path.startsWith(WEB_PUSH_PATH)),
  };
}

// A browser of the tests subscribed at the receiver, and its subscription as findLivePushSubscriptions() gives it: made
// for the key of the app unless another one is named, which it keeps as SHA-256, in hex, of the text of the key.
export function createWebPushSubscription(receiver, { publicKey = WEB_PUSH_KEYS.publicKey } = {}) {
  const subscriber = createWebPushSubscriber();
  const endpoint = `${receiver.url}${WEB_PUSH_PATH}${encodeBase64Url(randomBytes(ENDPOINT_TOKEN_BYTES))}`;

  return {
    subscriber,
    subscription: {
      id: uuidv7(),
      provider: NOTIFICATION_PROVIDER.WEBPUSH,
      token: endpoint,
      tokenHash: sha256(endpoint),
      p256dh: subscriber.p256dh,
      auth: subscriber.auth,
      vapidKeyHash: sha256(publicKey),
    },
  };
}

// What the browser of a subscription reads of a push the receiver took: the header of the body and its plaintext as JSON.
export function readWebPush(request, subscriber) {
  const { plaintext, ...header } = decryptWebPushPayload(request.bytes, subscriber);

  return { ...header, payload: JSON.parse(plaintext.toString(UTF8)) };
}

// What a push service checks of the Authorization of a push (RFC 8292), written here apart from the code under test.
const VAPID_AUTHORIZATION_REGEXP = /^vapid t=([A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*), k=([A-Za-z0-9_-]+)$/;
const VAPID_HEADER = Object.freeze({ alg: 'ES256', typ: 'JWT' });
const VAPID_MAX_LIFE_SECONDS = 86400;
const COORDINATE_BYTES = 32;
const JWK_POINT = Object.freeze({ kty: 'EC', crv: 'P-256' });
const ES256_SIGNATURE_ENCODING = 'ieee-p1363';

// An uncompressed point of P-256 as a key that checks an ES256 signature, r and s side by side; null for what is none.
function readVerifyingKey(publicKey) {
  const point = decodeBase64Url(publicKey);

  try {
    const x = point.subarray(UNCOMPRESSED_POINT.length, UNCOMPRESSED_POINT.length + COORDINATE_BYTES);
    const y = point.subarray(UNCOMPRESSED_POINT.length + COORDINATE_BYTES);
    const key = createPublicKey({ key: { ...JWK_POINT, x: encodeBase64Url(x), y: encodeBase64Url(y) }, format: JWK_FORMAT });

    return { key, dsaEncoding: ES256_SIGNATURE_ENCODING };
  } catch {
    return null;
  }
}

function isLivingToken(claims) {
  const now = toUnixSeconds(nowUtc());

  return Number.isInteger(claims?.exp) && claims.exp > now && claims.exp - now <= VAPID_MAX_LIFE_SECONDS;
}

// The checks of the Authorization of a push that failed, by name, and the token, the key, the header and the claims: the
// scheme of RFC 8292 with t and then k, k the public key of the app, an ES256 signature that k verifies, the origin of the
// endpoint as aud, an exp at most a day ahead, and the subject of the app as sub.
export function readVapidAuthorization(request, { audience, subject, publicKey = WEB_PUSH_KEYS.publicKey }) {
  const [, token = '', key = ''] = VAPID_AUTHORIZATION_REGEXP.exec(request.headers.authorization ?? '') ?? [];
  const parts = token.split(PART_SEPARATOR);
  const [header, claims] = parts.length === ASSERTION_PART_COUNT
    ? parts.slice(0, 2).map((part) => decodePart(part))
    : [null, null];
  const verifyingKey = readVerifyingKey(key);
  const checks = {
    scheme: token !== '',
    key: key === publicKey,
    signature: verifyingKey !== null && isSignedBy(parts, verifyingKey),
    header: header?.alg === VAPID_HEADER.alg && header?.typ === VAPID_HEADER.typ,
    audience: claims?.aud === audience,
    life: isLivingToken(claims),
    subject: claims?.sub === subject,
  };

  return {
    token,
    key,
    header,
    claims,
    failed: Object.keys(checks).filter((name) => !checks[name]),
  };
}
