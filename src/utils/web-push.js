import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { isUuid } from '#utils/id.js';
import {
  isNonEmptyArray,
  isNonEmptyString,
  isString,
} from '#utils/type.js';
import {
  isAllowedHost,
  isLoopbackHostname,
  isSecureWebUrl,
  toHostAddress,
} from '#utils/validate.js';
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { isUint8Array } from 'node:util/types';

const SIGNATURE = 'encryptWebPushPayload(plaintext, { p256dh, auth }, { salt, privateKey })';

const CURVE = 'prime256v1';
const EC_KEY_TYPE = 'ec';
const JWK_FORMAT = 'jwk';
const JWK_KEY_TYPE = 'EC';
const JWK_CURVE = 'P-256';
const DIGEST = 'sha256';
const CIPHER = 'aes-128-gcm';
const UTF8 = 'utf8';
const FRAGMENT_MARK = '#';
const UUID_SEPARATOR = '-';

const UNCOMPRESSED_POINT = 0x04;
const POINT_PREFIX_BYTES = 1;
const PUBLIC_KEY_BYTES = 65;
const COORDINATE_BYTES = 32;
const PRIVATE_KEY_BYTES = 32;
const AUTH_BYTES = 16;

export const WEB_PUSH_KEY_LENGTH = encodeBase64Url(Buffer.alloc(PUBLIC_KEY_BYTES)).length;
export const WEB_PUSH_AUTH_LENGTH = encodeBase64Url(Buffer.alloc(AUTH_BYTES)).length;

const SALT_BYTES = 16;
const RECORD_SIZE = 4096;
const RECORD_SIZE_BYTES = 4;
const KEY_ID_LENGTH_BYTES = 1;
const HEADER_BYTES = SALT_BYTES + RECORD_SIZE_BYTES + KEY_ID_LENGTH_BYTES;
const IKM_BYTES = 32;
const CONTENT_KEY_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const LAST_RECORD_DELIMITER = Buffer.of(0x02);

export const WEB_PUSH_CONTENT_ENCODING = 'aes128gcm';

const KEY_INFO = Buffer.from('WebPush: info\0');
const CONTENT_KEY_INFO = Buffer.from(`Content-Encoding: ${WEB_PUSH_CONTENT_ENCODING}\0`);
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0');

// A push service takes a body of 4096 bytes at least (RFC 8030), and the encryption adds its header, the delimiter and
// the tag of the record.
const MAX_BODY_BYTES = 4096;

export const WEB_PUSH_MAX_PLAINTEXT_BYTES = MAX_BODY_BYTES - HEADER_BYTES - PUBLIC_KEY_BYTES - LAST_RECORD_DELIMITER.length - TAG_BYTES;

// RFC 8292: a push service refuses a VAPID token that ends more than a day after it is sent.
export const VAPID_TOKEN_MAX_TTL = '24h';

// Apple asks for a VAPID token signed again no more often than once an hour.
export const VAPID_TOKEN_RENEWAL_AGE = '1h';

function toPublicJwk(bytes) {
  return {
    kty: JWK_KEY_TYPE,
    crv: JWK_CURVE,
    x: encodeBase64Url(bytes.subarray(POINT_PREFIX_BYTES, POINT_PREFIX_BYTES + COORDINATE_BYTES)),
    y: encodeBase64Url(bytes.subarray(POINT_PREFIX_BYTES + COORDINATE_BYTES)),
  };
}

// An uncompressed point of P-256 in base64url, as a browser gives p256dh and applicationServerKey: a compressed point
// would pass ECDH, and the JWK alone never sees the prefix.
export function isWebPushKey(value) {
  const bytes = decodeBase64Url(value);

  if (bytes?.length !== PUBLIC_KEY_BYTES || bytes[0] !== UNCOMPRESSED_POINT) {
    return false;
  }

  try {
    createPublicKey({ key: toPublicJwk(bytes), format: JWK_FORMAT });

    return true;
  } catch {
    return false;
  }
}

export function isWebPushAuth(value) {
  return decodeBase64Url(value)?.length === AUTH_BYTES;
}

// The one spelling URL gives an endpoint, as a browser does, so that its hash names one device. No port of its own: a
// push service speaks https on 443, and another port of its host could stall the drain or raise alerts of a TLS it never
// speaks. http and a port are for this machine alone, where a receiver of the tests listens.
export function isWebPushEndpoint(value, allowedHosts) {
  if (!isNonEmptyArray(allowedHosts) || !allowedHosts.every((host) => isNonEmptyString(host))) {
    throw new TypeError('isWebPushEndpoint(value, allowedHosts) requires the hosts of the push services an endpoint may name');
  }

  if (!isSecureWebUrl(value) || value.includes(FRAGMENT_MARK)) {
    return false;
  }

  const url = new URL(value);

  return url.href === value
    && (url.port === '' || isLoopbackHostname(url.hostname))
    && isAllowedHost(toHostAddress(url.hostname), allowedHosts);
}

// A Topic takes 32 characters of base64url at most (RFC 8030): the 32 hex digits of a UUID, without its hyphens.
export function toWebPushTopic(id) {
  if (!isUuid(id)) {
    throw new TypeError('toWebPushTopic(id) requires a UUID, whose hex digits make the Topic of a push');
  }

  return id.replaceAll(UUID_SEPARATOR, '');
}

// The registration writes it and the send compares it: a push service refuses a push signed with a key other than the
// one its subscription was made for.
export function toVapidKeyHash(publicKey) {
  if (!isWebPushKey(publicKey)) {
    throw new TypeError('toVapidKeyHash(publicKey) requires the public key of the app, an uncompressed point of P-256 in base64url');
  }

  return sha256(publicKey);
}

// The d of a new key in base64url: getPrivateKey() of ECDH drops the zeros a key may start with, the JWK keeps all 32
// bytes.
export function createWebPushPrivateKey() {
  return generateKeyPairSync(EC_KEY_TYPE, { namedCurve: CURVE }).privateKey.export({ format: JWK_FORMAT }).d;
}

// null for what is no P-256 scalar of 32 bytes in base64url: setPrivateKey() takes a key of any length.
export function readWebPushPublicKey(privateKey) {
  const bytes = decodeBase64Url(privateKey);

  if (bytes?.length !== PRIVATE_KEY_BYTES) {
    return null;
  }

  try {
    return encodeBase64Url(createECDH(CURVE).setPrivateKey(bytes).getPublicKey());
  } catch {
    return null;
  }
}

// What signs a VAPID token: a JWK of P-256 is refused without x and y, the point its d makes.
export function createVapidSigningKey(privateKey) {
  const publicKey = readWebPushPublicKey(privateKey);

  if (publicKey === null) {
    throw new TypeError(`createVapidSigningKey(privateKey) requires a P-256 scalar of ${PRIVATE_KEY_BYTES} bytes in base64url`);
  }

  return createPrivateKey({ key: { ...toPublicJwk(decodeBase64Url(publicKey)), d: privateKey }, format: JWK_FORMAT });
}

function readPlaintext(plaintext) {
  const bytes = isString(plaintext)
    ? Buffer.from(plaintext, UTF8)
    : plaintext;

  if (!isUint8Array(bytes)) {
    throw new TypeError(`${SIGNATURE} requires the plaintext as a string or as bytes`);
  }

  if (bytes.length > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new RangeError(`${SIGNATURE} requires a plaintext of ${WEB_PUSH_MAX_PLAINTEXT_BYTES} bytes at most, which every push service takes once encrypted`);
  }

  return bytes;
}

function readSalt(salt) {
  if (salt === undefined) {
    return randomBytes(SALT_BYTES);
  }

  const bytes = decodeBase64Url(salt);

  if (bytes?.length !== SALT_BYTES) {
    throw new TypeError(`${SIGNATURE} requires salt to be ${SALT_BYTES} bytes in base64url`);
  }

  return bytes;
}

function createSender(privateKey) {
  const sender = createECDH(CURVE);

  if (privateKey === undefined) {
    sender.generateKeys();

    return sender;
  }

  if (readWebPushPublicKey(privateKey) === null) {
    throw new TypeError(`${SIGNATURE} requires privateKey to be a P-256 scalar of ${PRIVATE_KEY_BYTES} bytes in base64url`);
  }

  return sender.setPrivateKey(decodeBase64Url(privateKey));
}

// hkdfSync() puts the input key before the salt, the reverse of RFC 5869, and has no expand alone: each key of the
// content takes the extract of its round once more.
function deriveContentKeys({
  secret,
  auth,
  salt,
  receiverKey,
  senderKey,
}) {
  const ikm = hkdfSync(DIGEST, secret, auth, Buffer.concat([KEY_INFO, receiverKey, senderKey]), IKM_BYTES);

  return {
    key: hkdfSync(DIGEST, ikm, salt, CONTENT_KEY_INFO, CONTENT_KEY_BYTES),
    nonce: hkdfSync(DIGEST, ikm, salt, NONCE_INFO, NONCE_BYTES),
  };
}

function writeHeader(salt, senderKey) {
  const header = Buffer.alloc(HEADER_BYTES);

  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(senderKey.length, SALT_BYTES + RECORD_SIZE_BYTES);

  return Buffer.concat([header, senderKey]);
}

// A salt or a key of the sender given twice would encrypt two messages under one key and nonce: only the test of the
// vector of RFC 8291 gives them.
export function encryptWebPushPayload(plaintext, { p256dh, auth } = {}, { salt, privateKey } = {}) {
  const bytes = readPlaintext(plaintext);

  if (!isWebPushKey(p256dh) || !isWebPushAuth(auth)) {
    throw new TypeError(`${SIGNATURE} requires the keys of the subscription in base64url: p256dh, an uncompressed point of P-256, and auth, ${AUTH_BYTES} bytes`);
  }

  const receiverKey = decodeBase64Url(p256dh);
  const sender = createSender(privateKey);
  const senderKey = sender.getPublicKey();
  const saltBytes = readSalt(salt);
  const { key, nonce } = deriveContentKeys({
    secret: sender.computeSecret(receiverKey),
    auth: decodeBase64Url(auth),
    salt: saltBytes,
    receiverKey,
    senderKey,
  });
  const cipher = createCipheriv(CIPHER, key, nonce);

  return Buffer.concat([
    writeHeader(saltBytes, senderKey),
    cipher.update(bytes),
    cipher.update(LAST_RECORD_DELIMITER),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
