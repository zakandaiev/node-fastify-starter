import { createWebPushSubscriber, decryptWebPushPayload, WEB_PUSH_KEYS } from '#root/tests/helper/push.js';
import { convertStringToMs } from '#utils/date.js';
import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import { uuidv7 } from '#utils/id.js';
import { JWT_ALGORITHM, signJwt } from '#utils/jwt.js';
import {
  createVapidSigningKey,
  createWebPushPrivateKey,
  encryptWebPushPayload,
  isWebPushAuth,
  isWebPushEndpoint,
  isWebPushKey,
  readWebPushPublicKey,
  toVapidKeyHash,
  toWebPushTopic,
  VAPID_TOKEN_MAX_TTL,
  WEB_PUSH_AUTH_LENGTH,
  WEB_PUSH_CONTENT_ENCODING,
  WEB_PUSH_KEY_LENGTH,
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
} from '#utils/web-push.js';
import assert from 'node:assert/strict';
import {
  createHash,
  createPublicKey,
  ECDH,
  verify,
} from 'node:crypto';
import { describe, test } from 'node:test';

// RFC 8291, Appendix A and section 5: the sender is the application server, the receiver the browser.
const VECTOR = Object.freeze({
  plaintext: 'When I grow up, I want to be a watermelon',
  senderPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  senderPublicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  receiverPrivateKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  receiverPublicKey: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
});

// Section 5 gives the body a Content-Length of 145, which erratum 5230 corrects to 144.
const VECTOR_BODY_BYTES = 144;
const RECORD_SIZE = 4096;
const MAX_BODY_BYTES = 4096;
const HEADER_BYTES = 86;
const TAG_BYTES = 16;
const DELIMITER_BYTES = 1;

const SUBSCRIPTION = Object.freeze({ p256dh: VECTOR.receiverPublicKey, auth: VECTOR.auth });
const SENDER = Object.freeze({ salt: VECTOR.salt, privateKey: VECTOR.senderPrivateKey });
const RECEIVER = Object.freeze({ privateKey: VECTOR.receiverPrivateKey, auth: VECTOR.auth });

const SIGNATURE = 'encryptWebPushPayload(plaintext, { p256dh, auth }, { salt, privateKey })';
const PLAINTEXT_REFUSAL = `${SIGNATURE} requires the plaintext as a string or as bytes`;
const SIZE_REFUSAL = `${SIGNATURE} requires a plaintext of 3993 bytes at most, which every push service takes once encrypted`;
const KEYS_REFUSAL = `${SIGNATURE} requires the keys of the subscription in base64url: p256dh, an uncompressed point of P-256, and auth, 16 bytes`;
const SALT_REFUSAL = `${SIGNATURE} requires salt to be 16 bytes in base64url`;
const SENDER_REFUSAL = `${SIGNATURE} requires privateKey to be a P-256 scalar of 32 bytes in base64url`;

// Two bytes in UTF-8 each.
const TWO_BYTE_LETTER = 'є';

// The order of P-256: no scalar reaches it.
const CURVE_ORDER = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex');
const LAST_SCALAR = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632550', 'hex');

// About one key in 256 starts with a zero byte: so many keys miss one once in about 10^5 runs.
const GENERATED_KEY_COUNT = 3000;

// The push services of the browsers, as the config of Web Push names them, and this machine, where a receiver of the tests
// listens.
const PUSH_SERVICES = Object.freeze(['fcm.googleapis.com', 'jmt17.google.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com']);
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost']);

// Endpoints of the forms the browsers give: Chrome, its Beta, Dev and Canary, Chrome on its newer path, Firefox, Safari,
// and Edge with the escapes of its token.
const BROWSER_ENDPOINTS = Object.freeze([
  'https://fcm.googleapis.com/fcm/send/dpH5lCsTSSM:APA91bHqjZxM0VImWWqDRN7U0a3AycjUf4O-byuxb_wJsKRaKvV_iKw56s16ekq6FUqoCF7k2nICUpd8fHPxVTgqLunFeVeB9lLCQZyohyAztTH8ZQL9WCxKpA6dvTG_TUIhQUFq_n',
  'https://jmt17.google.com/fcm/send/cR0Y3TQkZbM:APA91bG1-test_device',
  'https://fcm.googleapis.com/wp/fXyPu0Wd3Hs:APA91bE-test_device',
  'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABnTestDevice0123456789_-abcdefABCDEF',
  'https://web.push.apple.com/QGuXbQ2tN0lLrIgHZRF0Kz6uMFUYDOpBQTP3cQqaeb2s-test',
  'https://wns2-par02p.notify.windows.com/w/?token=BQYAAABgTestDevice%2bc%2fd%3d',
]);

const ENDPOINT_REFUSAL = 'isWebPushEndpoint(value, allowedHosts) requires the hosts of the push services an endpoint may name';
const TOPIC_REFUSAL = 'toWebPushTopic(id) requires a UUID, whose hex digits make the Topic of a push';
const KEY_HASH_REFUSAL = 'toVapidKeyHash(publicKey) requires the public key of the app, an uncompressed point of P-256 in base64url';
const SIGNING_KEY_REFUSAL = 'createVapidSigningKey(privateKey) requires a P-256 scalar of 32 bytes in base64url';

// RFC 8030: a Topic is 1 to 32 characters of base64url.
const TOPIC_REGEXP = /^[A-Za-z0-9_-]{1,32}$/;
const SHA256_HEX_REGEXP = /^[0-9a-f]{64}$/;
const TOKEN_PART_SEPARATOR = '.';

function encodeBytes(...parts) {
  return encodeBase64Url(Buffer.concat(parts.map((part) => Buffer.from(part))));
}

// The last character of a text of base64url with a spare bit set: the same bytes, never as the encoder writes them.
function withSpareBit(text) {
  return `${text.slice(0, -1)}${String.fromCharCode(text.charCodeAt(text.length - 1) + 1)}`;
}

function toStandardBase64(text) {
  return decodeBase64Url(text).toString('base64');
}

// Points that are no uncompressed point of P-256: compressed, of another prefix, off the curve (its x for its y too), at
// zero, with x above the prime of the field, without the prefix and one byte too long.
function listWrongPoints() {
  const point = decodeBase64Url(VECTOR.receiverPublicKey);
  const x = point.subarray(1, 33);

  return [
    encodeBase64Url(ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'compressed')),
    encodeBytes([0x05], point.subarray(1)),
    encodeBytes([0x04], x, x),
    encodeBytes([0x04], Buffer.alloc(64)),
    encodeBytes([0x04], Buffer.alloc(64, 0xff)),
    encodeBase64Url(point.subarray(1)),
    encodeBytes(point, [0x00]),
  ];
}

describe('encryptWebPushPayload', () => {
  test('reproduces the body of RFC 8291, Appendix A, byte for byte from its plaintext, its keys and its salt: 144 bytes, from a text or its bytes alike', () => {
    const body = encryptWebPushPayload(VECTOR.plaintext, SUBSCRIPTION, SENDER);

    assert.equal(body.length, VECTOR_BODY_BYTES);
    assert.equal(encodeBase64Url(body), VECTOR.body);
    assert.deepEqual(encryptWebPushPayload(Buffer.from(VECTOR.plaintext), SUBSCRIPTION, SENDER), body);
  });

  test('writes the header of RFC 8188, the salt, a record size of 4096 and the public key of the sender, before one record a browser reads back', () => {
    const read = decryptWebPushPayload(encryptWebPushPayload(VECTOR.plaintext, SUBSCRIPTION, SENDER), RECEIVER);

    assert.deepEqual({ ...read, plaintext: read.plaintext.toString() }, {
      salt: VECTOR.salt,
      recordSize: RECORD_SIZE,
      senderKey: VECTOR.senderPublicKey,
      plaintext: VECTOR.plaintext,
    });
    assert.equal(decryptWebPushPayload(decodeBase64Url(VECTOR.body), RECEIVER).plaintext.toString(), VECTOR.plaintext);
  });

  test('takes a new salt and a new key of the sender for each message: two bodies of one message differ, and the browser reads both', () => {
    const subscriber = createWebPushSubscriber();
    const bodies = [1, 2].map(() => encryptWebPushPayload(VECTOR.plaintext, subscriber));
    const [first, second] = bodies.map((body) => decryptWebPushPayload(body, subscriber));

    assert.notEqual(first.salt, second.salt);
    assert.notEqual(first.senderKey, second.senderKey);
    [first, second].forEach((read) => {
      assert.equal(read.plaintext.toString(), VECTOR.plaintext);
      assert.equal(isWebPushKey(read.senderKey), true);
    });
  });

  test('encrypts an empty plaintext to the header, the delimiter and the tag alone', () => {
    const subscriber = createWebPushSubscriber();
    const body = encryptWebPushPayload('', subscriber);

    assert.equal(body.length, HEADER_BYTES + DELIMITER_BYTES + TAG_BYTES);
    assert.equal(decryptWebPushPayload(body, subscriber).plaintext.length, 0);
  });

  test('takes a plaintext of 3993 bytes of UTF-8 at most, which makes a body of 4096 bytes, and refuses a byte more, as it refuses 2000 letters of two bytes', () => {
    const subscriber = createWebPushSubscriber();
    const longest = `${TWO_BYTE_LETTER.repeat((WEB_PUSH_MAX_PLAINTEXT_BYTES - 1) / 2)}a`;
    const body = encryptWebPushPayload(longest, subscriber);

    assert.equal(WEB_PUSH_MAX_PLAINTEXT_BYTES, MAX_BODY_BYTES - HEADER_BYTES - DELIMITER_BYTES - TAG_BYTES);
    assert.equal(body.length, MAX_BODY_BYTES);
    assert.equal(decryptWebPushPayload(body, subscriber).plaintext.toString(), longest);
    [`${longest}a`, TWO_BYTE_LETTER.repeat(2000), Buffer.alloc(WEB_PUSH_MAX_PLAINTEXT_BYTES + 1)].forEach((plaintext, index) => {
      assert.throws(() => encryptWebPushPayload(plaintext, subscriber), { name: 'RangeError', message: SIZE_REFUSAL }, String(index));
    });
  });

  test('refuses, before it encrypts, a plaintext that is no text and no bytes, keys of a subscription that are not valid, and a salt or a key of the sender that is not', () => {
    [null, undefined, 42, {}, [1, 2]].forEach((plaintext, index) => {
      assert.throws(() => encryptWebPushPayload(plaintext, SUBSCRIPTION), { name: 'TypeError', message: PLAINTEXT_REFUSAL }, String(index));
    });
    [
      undefined,
      {},
      { p256dh: VECTOR.receiverPublicKey },
      { auth: VECTOR.auth },
      ...listWrongPoints().map((p256dh) => ({ p256dh, auth: VECTOR.auth })),
      { p256dh: VECTOR.receiverPublicKey, auth: withSpareBit(VECTOR.auth) },
      { p256dh: VECTOR.receiverPublicKey, auth: VECTOR.auth.slice(1) },
    ].forEach((keys, index) => {
      assert.throws(() => encryptWebPushPayload(VECTOR.plaintext, keys), { name: 'TypeError', message: KEYS_REFUSAL }, String(index));
    });
    ['', VECTOR.salt.slice(1), `${VECTOR.salt}AA`, withSpareBit(VECTOR.salt), decodeBase64Url(VECTOR.salt), 16].forEach((salt, index) => {
      assert.throws(() => encryptWebPushPayload(VECTOR.plaintext, SUBSCRIPTION, { salt }), { name: 'TypeError', message: SALT_REFUSAL }, String(index));
    });
    ['', VECTOR.senderPrivateKey.slice(1), encodeBase64Url(Buffer.alloc(32)), encodeBase64Url(CURVE_ORDER), VECTOR.senderPublicKey, null].forEach((privateKey, index) => {
      assert.throws(() => encryptWebPushPayload(VECTOR.plaintext, SUBSCRIPTION, { privateKey }), { name: 'TypeError', message: SENDER_REFUSAL }, String(index));
    });
  });
});

describe('isWebPushKey', () => {
  test('takes an uncompressed point of P-256 in base64url, 87 characters, as a browser gives p256dh and applicationServerKey', () => {
    [VECTOR.receiverPublicKey, VECTOR.senderPublicKey, WEB_PUSH_KEYS.publicKey, createWebPushSubscriber().p256dh].forEach((value) => {
      assert.equal(value.length, 87);
      assert.equal(isWebPushKey(value), true, value);
    });
  });

  test('refuses a point that is compressed, of another prefix, off the curve, at zero, out of the field, without its prefix or too long, and a text that is no strict base64url of one', () => {
    [
      ...listWrongPoints(),
      withSpareBit(VECTOR.receiverPublicKey),
      `${VECTOR.receiverPublicKey}=`,
      toStandardBase64(VECTOR.receiverPublicKey),
      ` ${VECTOR.receiverPublicKey}`,
      '',
      null,
      undefined,
      42,
      decodeBase64Url(VECTOR.receiverPublicKey),
    ].forEach((value, index) => {
      assert.equal(isWebPushKey(value), false, String(index));
    });
  });
});

describe('isWebPushAuth', () => {
  test('takes 16 bytes in base64url, 22 characters, as a browser gives the auth secret', () => {
    [VECTOR.auth, createWebPushSubscriber().auth, encodeBase64Url(Buffer.alloc(16))].forEach((value) => {
      assert.equal(isWebPushAuth(value), true, value);
    });
  });

  test('refuses 15 or 17 bytes, a spare bit set, padding, the alphabet of plain base64 and what is no text', () => {
    [
      encodeBase64Url(Buffer.alloc(15)),
      encodeBase64Url(Buffer.alloc(17)),
      withSpareBit(VECTOR.auth),
      `${VECTOR.auth}==`,
      toStandardBase64('_____________________w'),
      '',
      null,
      undefined,
      16,
      decodeBase64Url(VECTOR.auth),
    ].forEach((value, index) => {
      assert.equal(isWebPushAuth(value), false, String(index));
    });
  });
});

describe('readWebPushPublicKey', () => {
  test('gives the uncompressed public point of a P-256 scalar of 32 bytes in base64url, as RFC 8291 pairs its keys', () => {
    assert.equal(readWebPushPublicKey(VECTOR.senderPrivateKey), VECTOR.senderPublicKey);
    assert.equal(readWebPushPublicKey(VECTOR.receiverPrivateKey), VECTOR.receiverPublicKey);
    assert.equal(readWebPushPublicKey(WEB_PUSH_KEYS.privateKey), WEB_PUSH_KEYS.publicKey);
    assert.equal(isWebPushKey(readWebPushPublicKey(encodeBase64Url(LAST_SCALAR))), true);
  });

  test('gives null for what is no such scalar: 31 or 33 bytes, zero, the order of the curve, a spare bit, padding, a public key or what is no text', () => {
    const scalar = decodeBase64Url(VECTOR.senderPrivateKey);

    [
      encodeBase64Url(scalar.subarray(1)),
      encodeBytes([0x00], scalar),
      encodeBase64Url(Buffer.alloc(32)),
      encodeBase64Url(CURVE_ORDER),
      encodeBase64Url(Buffer.alloc(32, 0xff)),
      withSpareBit(VECTOR.senderPrivateKey),
      `${VECTOR.senderPrivateKey}=`,
      VECTOR.senderPublicKey,
      '',
      null,
      undefined,
      scalar,
    ].forEach((value, index) => {
      assert.equal(readWebPushPublicKey(value), null, String(index));
    });
  });
});

describe('createWebPushPrivateKey', () => {
  test('makes a new P-256 scalar each time, all 32 bytes in base64url even when it starts with a zero byte', () => {
    const keys = Array.from({ length: GENERATED_KEY_COUNT }, () => createWebPushPrivateKey());

    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys.some((key) => decodeBase64Url(key)[0] === 0), 'no key started with a zero byte');
    keys.forEach((key) => {
      assert.equal(decodeBase64Url(key)?.length, 32, key);
      assert.equal(isWebPushKey(readWebPushPublicKey(key)), true, key);
    });
  });
});

describe('VAPID_TOKEN_MAX_TTL', () => {
  test('is a day, the longest life RFC 8292 lets a VAPID token have', () => {
    assert.equal(convertStringToMs(VAPID_TOKEN_MAX_TTL), convertStringToMs('1d'));
  });
});

describe('WEB_PUSH_KEY_LENGTH and WEB_PUSH_AUTH_LENGTH', () => {
  test('are the 87 and the 22 characters of base64url a browser gives a key of P-256 and an auth secret in', () => {
    assert.deepEqual([WEB_PUSH_KEY_LENGTH, WEB_PUSH_AUTH_LENGTH], [VECTOR.receiverPublicKey.length, VECTOR.auth.length]);
    assert.deepEqual([WEB_PUSH_KEY_LENGTH, WEB_PUSH_AUTH_LENGTH], [87, 22]);
  });
});

describe('WEB_PUSH_CONTENT_ENCODING', () => {
  test('is aes128gcm, the coding of RFC 8188 the body of a push is sent in', () => {
    assert.equal(WEB_PUSH_CONTENT_ENCODING, 'aes128gcm');
  });
});

describe('isWebPushEndpoint', () => {
  test('takes an endpoint of each push service of the browsers, a subdomain of one of the allowed hosts among them, in the spelling URL gives it', () => {
    BROWSER_ENDPOINTS.forEach((endpoint) => {
      assert.equal(new URL(endpoint).href, endpoint);
      assert.equal(isWebPushEndpoint(endpoint, PUSH_SERVICES), true, endpoint);
    });
  });

  test('takes http and a port on this machine alone, where a receiver of the tests listens', () => {
    ['http://127.0.0.1:5000/webpush/device', 'http://localhost:5000/webpush/device', 'https://127.0.0.1/webpush/device'].forEach((endpoint) => {
      assert.equal(isWebPushEndpoint(endpoint, LOOPBACK_HOSTS), true, endpoint);
    });
    assert.equal(isWebPushEndpoint('http://127.0.0.1:5000/webpush/device', PUSH_SERVICES), false);
  });

  test('refuses plain http, a port, credentials and a fragment on a push service, and every other spelling than the one of URL', () => {
    [
      'http://fcm.googleapis.com/fcm/send/device',
      'https://fcm.googleapis.com:8443/fcm/send/device',
      'https://fcm.googleapis.com:80/fcm/send/device',
      'https://fcm.googleapis.com:443/fcm/send/device',
      'https://anna:secret@fcm.googleapis.com/fcm/send/device',
      'https://anna@fcm.googleapis.com/fcm/send/device',
      'https://@fcm.googleapis.com/fcm/send/device',
      'https://fcm.googleapis.com/fcm/send/device#',
      'https://fcm.googleapis.com/fcm/send/device#push',
      'https://FCM.googleapis.com/fcm/send/device',
      'HTTPS://fcm.googleapis.com/fcm/send/device',
      'https://fcm.googleapis.com',
      'https://fcm.googleapis.com/fcm/send/a device',
      'https://fcm.googleapis.com/fcm/send/../device',
      ' https://fcm.googleapis.com/fcm/send/device',
      'https://fcm.googleapis.com/fcm/send/device\n',
      'https://fcm.googleapis.com/fcm/send/\tdevice',
      'wss://push.services.mozilla.com/',
    ].forEach((endpoint) => {
      assert.equal(isWebPushEndpoint(endpoint, PUSH_SERVICES), false, endpoint);
    });
  });

  test('refuses a host off the list: one that merely ends with the letters of an allowed host, one that holds it, the legacy endpoints of GCM, and the hosts of the domains of Apple and Mozilla that are no push services', () => {
    [
      'https://example.com/push/device',
      'https://xfcm.googleapis.com/fcm/send/device',
      'https://fcm.googleapis.com.example.com/fcm/send/device',
      'https://android.googleapis.com/gcm/send/device',
      'https://apple.com/push/device',
      'https://127.0.0.1/webpush/device',
      'https://courier.push.apple.com/x',
      'https://api.push.apple.com/x',
      'https://push.services.mozilla.com/x',
    ].forEach((endpoint) => {
      assert.equal(isWebPushEndpoint(endpoint, PUSH_SERVICES), false, endpoint);
    });
  });

  test('refuses what is no text', () => {
    [null, undefined, 42, new URL(BROWSER_ENDPOINTS[0]), [BROWSER_ENDPOINTS[0]]].forEach((value, index) => {
      assert.equal(isWebPushEndpoint(value, PUSH_SERVICES), false, String(index));
    });
  });

  test('throws without the hosts of the push services: a non-empty list of names', () => {
    [undefined, null, [], 'fcm.googleapis.com', [''], [42]].forEach((allowedHosts, index) => {
      assert.throws(() => isWebPushEndpoint(BROWSER_ENDPOINTS[0], allowedHosts), { name: 'TypeError', message: ENDPOINT_REFUSAL }, String(index));
    });
  });
});

describe('toWebPushTopic', () => {
  test('gives the 32 hex digits of a UUID, a Topic of RFC 8030', () => {
    const id = uuidv7();

    assert.equal(toWebPushTopic('0193a2b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b'), '0193a2b4c5d67e8f9a0b1c2d3e4f5a6b');
    assert.equal(toWebPushTopic(id), id.replaceAll('-', ''));
    assert.match(toWebPushTopic(id), TOPIC_REGEXP);
  });

  test('throws for what is no UUID in lower case', () => {
    const id = uuidv7();

    ['', 'not-a-uuid', id.toUpperCase(), id.replaceAll('-', ''), `${id}0`, null, undefined, 42].forEach((value, index) => {
      assert.throws(() => toWebPushTopic(value), { name: 'TypeError', message: TOPIC_REFUSAL }, String(index));
    });
  });
});

describe('toVapidKeyHash', () => {
  test('gives SHA-256, in hex, of the text of a public key, one for each key', () => {
    const hash = toVapidKeyHash(WEB_PUSH_KEYS.publicKey);

    assert.equal(hash, createHash('sha256').update(WEB_PUSH_KEYS.publicKey).digest('hex'));
    assert.match(hash, SHA256_HEX_REGEXP);
    assert.notEqual(toVapidKeyHash(VECTOR.senderPublicKey), toVapidKeyHash(VECTOR.receiverPublicKey));
  });

  test('throws for what is no uncompressed point of P-256 in base64url: a private key, a compressed point, a text of plain base64', () => {
    [WEB_PUSH_KEYS.privateKey, ...listWrongPoints(), toStandardBase64(VECTOR.senderPublicKey), '', null, undefined].forEach((value, index) => {
      assert.throws(() => toVapidKeyHash(value), { name: 'TypeError', message: KEY_HASH_REFUSAL }, String(index));
    });
  });
});

describe('createVapidSigningKey', () => {
  test('makes of a P-256 scalar the private key whose public point is the one a browser subscribes with, as RFC 8291 pairs its keys', () => {
    [[VECTOR.senderPrivateKey, VECTOR.senderPublicKey], [WEB_PUSH_KEYS.privateKey, WEB_PUSH_KEYS.publicKey]].forEach(([privateKey, publicKey]) => {
      const key = createVapidSigningKey(privateKey);
      const { x, y } = createPublicKey(key).export({ format: 'jwk' });

      assert.deepEqual([key.type, key.asymmetricKeyType, key.asymmetricKeyDetails.namedCurve], ['private', 'ec', 'prime256v1']);
      assert.equal(encodeBytes([0x04], decodeBase64Url(x), decodeBase64Url(y)), publicKey);
    });
  });

  test('signs an ES256 token the public key of the app verifies', () => {
    const key = createVapidSigningKey(WEB_PUSH_KEYS.privateKey);
    const token = signJwt({ aud: 'https://fcm.googleapis.com', exp: 1 }, { algorithm: JWT_ALGORITHM.ES256, key });
    const [header, claims, signature] = token.split(TOKEN_PART_SEPARATOR);
    const signed = Buffer.from([header, claims].join(TOKEN_PART_SEPARATOR));

    assert.equal(verify('sha256', signed, { key: createPublicKey(key), dsaEncoding: 'ieee-p1363' }, decodeBase64Url(signature)), true);
  });

  test('throws for what is no P-256 scalar of 32 bytes in base64url', () => {
    const scalar = decodeBase64Url(VECTOR.senderPrivateKey);

    [encodeBase64Url(scalar.subarray(1)), encodeBase64Url(Buffer.alloc(32)), encodeBase64Url(CURVE_ORDER), VECTOR.senderPublicKey, '', null, scalar].forEach((value, index) => {
      assert.throws(() => createVapidSigningKey(value), { name: 'TypeError', message: SIGNING_KEY_REFUSAL }, String(index));
    });
  });
});
