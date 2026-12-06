import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import {
  decodeSigningKey,
  isSigningKey,
  JWT_ALGORITHM,
  signJwt,
} from '#utils/jwt.js';
import assert from 'node:assert/strict';
import {
  createPrivateKey,
  createPublicKey,
  createSecretKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from 'node:crypto';
import { describe, test } from 'node:test';

const PEM_KEYS = Object.freeze({
  privateKeyEncoding: Object.freeze({ type: 'pkcs8', format: 'pem' }),
  publicKeyEncoding: Object.freeze({ type: 'spki', format: 'pem' }),
});
const RSA_OPTIONS = Object.freeze({ modulusLength: 2048, ...PEM_KEYS });

const RSA = generateKeyPairSync('rsa', RSA_OPTIONS);
const OTHER_RSA = generateKeyPairSync('rsa', RSA_OPTIONS);

// Keys of other types: an EC key of P-256 signs ES256, and node:crypto pads an RSA-PSS key as PSS, which RS256 is not.
const EC = generateKeyPairSync('ec', { namedCurve: 'P-256', ...PEM_KEYS });
const OTHER_EC = generateKeyPairSync('ec', { namedCurve: 'P-256', ...PEM_KEYS });
const RSA_PSS = generateKeyPairSync('rsa-pss', RSA_OPTIONS);

// EC keys of other curves: P-384 signs ES384, and secp256k1 is the curve of ES256K.
const EC_P384 = generateKeyPairSync('ec', { namedCurve: 'P-384', ...PEM_KEYS });
const EC_SECP256K1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1', ...PEM_KEYS });

const SIGNATURE_BYTES = 256;
const ES256_SIGNATURE_BYTES = 64;
const DIGEST = 'sha256';
const UTF8 = 'utf8';
const PART_SEPARATOR = '.';
const PART_REGEXP = /^[A-Za-z0-9_-]+$/;
const IEEE_P1363 = 'ieee-p1363';

// Where a tool that wraps base64 breaks its lines, as PEM does.
const PEM_LINE_LENGTH = 64;

const SIGNATURE = 'signJwt(claims, { algorithm, key, keyId })';
const CLAIMS_REFUSAL = `${SIGNATURE} requires the claims as a plain object`;
const ALGORITHM_REFUSAL = `${SIGNATURE} requires an algorithm of JWT_ALGORITHM: RS256, ES256`;
const KEY_REFUSAL = `${SIGNATURE} requires key to be a private key: a KeyObject or a PEM`;
const KEY_TYPE_REFUSAL = `${SIGNATURE} requires a private rsa key for its algorithm`;
const EC_KEY_REFUSAL = `${SIGNATURE} requires a private ec key of P-256 for its algorithm`;
const KEY_ID_REFUSAL = `${SIGNATURE} requires keyId to be a non-empty string or null`;

// The claims of the assertion a Google service account trades for an access token.
const CLAIMS = Object.freeze({
  iss: 'fcm-sender@nfs-test-project.iam.gserviceaccount.com',
  scope: 'https://www.googleapis.com/auth/firebase.messaging',
  aud: 'https://oauth2.googleapis.com/token',
  iat: 1764928800,
  exp: 1764932400,
});
const KEY_ID = '0123456789abcdef0123456789abcdef01234567';

const RS256 = Object.freeze({ algorithm: JWT_ALGORITHM.RS256, key: RSA.privateKey });
const ES256 = Object.freeze({ algorithm: JWT_ALGORITHM.ES256, key: EC.privateKey });

// The claims of a VAPID token of Web Push.
const VAPID_CLAIMS = Object.freeze({ aud: 'https://fcm.googleapis.com', exp: 1764972000, sub: 'https://app.test' });

// RFC 8292, section 2.4: a VAPID token and the public key k of the application server that signed it.
const RFC_8292_TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA';
const RFC_8292_KEY = 'BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs';
const COORDINATE_BYTES = 32;

function readParts(token) {
  const parts = token.split(PART_SEPARATOR);
  const [header, payload, signature] = parts;

  return {
    parts,
    header: JSON.parse(decodeBase64Url(header).toString(UTF8)),
    payload: JSON.parse(decodeBase64Url(payload).toString(UTF8)),
    input: Buffer.from(`${header}${PART_SEPARATOR}${payload}`),
    signature: decodeBase64Url(signature),
  };
}

function isVerified(token, publicKey = RSA.publicKey) {
  const { input, signature } = readParts(token);

  return verify(DIGEST, input, publicKey, signature);
}

// The check of a push service: a signature of r and s side by side, as RFC 7518 writes ECDSA, against the public key.
function isEs256Verified(token, publicKey = EC.publicKey) {
  const { input, signature } = readParts(token);

  return verify(DIGEST, input, { key: publicKey, dsaEncoding: IEEE_P1363 }, signature);
}

// The uncompressed point of RFC 8292 as the public key it is.
function toPublicKey(point) {
  const bytes = decodeBase64Url(point);
  const x = encodeBase64Url(bytes.subarray(1, 1 + COORDINATE_BYTES));
  const y = encodeBase64Url(bytes.subarray(1 + COORDINATE_BYTES));

  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
    },
    format: 'jwk',
  });
}

function encodePart(value) {
  return encodeBase64Url(JSON.stringify(value));
}

describe('signJwt', () => {
  test('signs claims with RS256 as a compact JWS: three parts of base64url without padding, the header naming the algorithm, the type and the key, the claims as given, and a signature of the public key', () => {
    const token = signJwt(CLAIMS, { ...RS256, keyId: KEY_ID });
    const {
      parts,
      header,
      payload,
      signature,
    } = readParts(token);

    assert.equal(parts.length, 3);
    parts.forEach((part) => assert.match(part, PART_REGEXP));
    assert.deepEqual(header, { alg: JWT_ALGORITHM.RS256, typ: 'JWT', kid: KEY_ID });
    assert.deepEqual(payload, CLAIMS);
    assert.equal(signature.length, SIGNATURE_BYTES);
    assert.equal(isVerified(token), true);
  });

  test('leaves kid out without a key id, and signs alike with the PEM and with its KeyObject: the same input gives the same token', () => {
    const token = signJwt(CLAIMS, RS256);

    assert.deepEqual(readParts(token).header, { alg: JWT_ALGORITHM.RS256, typ: 'JWT' });
    assert.equal(signJwt(CLAIMS, { ...RS256, keyId: null }), token);
    assert.equal(signJwt(CLAIMS, { ...RS256, key: createPrivateKey(RSA.privateKey) }), token);
    assert.equal(isVerified(token), true);
  });

  test('gives a token that fails the check once a part is changed or under another key', () => {
    const token = signJwt(CLAIMS, { ...RS256, keyId: KEY_ID });
    const [header, , signature] = token.split(PART_SEPARATOR);
    const longer = [header, encodePart({ ...CLAIMS, exp: CLAIMS.exp + 1 }), signature].join(PART_SEPARATOR);
    const unnamed = [encodePart({ alg: JWT_ALGORITHM.RS256, typ: 'JWT' }), ...token.split(PART_SEPARATOR).slice(1)].join(PART_SEPARATOR);

    assert.equal(isVerified(longer), false);
    assert.equal(isVerified(unnamed), false);
    assert.equal(isVerified(token, OTHER_RSA.publicKey), false);
    assert.equal(isVerified(signJwt(CLAIMS, { ...RS256, key: OTHER_RSA.privateKey }), OTHER_RSA.publicKey), true);
  });

  test('writes the claims as JSON in UTF-8, a text of any script and a character outside the basic plane among them', () => {
    const claims = { sub: 'Їжак 山田 😀', nested: { list: [1, 'два', null] } };

    assert.deepEqual(readParts(signJwt(claims, RS256)).payload, claims);
  });

  test('refuses, before it signs, claims that are no plain object, an algorithm outside JWT_ALGORITHM, a key that is no private RSA key and a key id that is no text', () => {
    [null, undefined, [], 'claims', 42, new Date()].forEach((claims) => {
      assert.throws(() => signJwt(claims, RS256), { name: 'TypeError', message: CLAIMS_REFUSAL }, String(claims));
    });
    ['HS256', 'none', 'rs256', 'es256', 'ES384', 'ES256K', 'PS256', undefined].forEach((algorithm) => {
      assert.throws(() => signJwt(CLAIMS, { ...RS256, algorithm }), { name: 'TypeError', message: ALGORITHM_REFUSAL }, String(algorithm));
    });
    assert.throws(() => signJwt(CLAIMS), { name: 'TypeError', message: ALGORITHM_REFUSAL });
    [undefined, null, '', 'not a key', RSA.publicKey, 42].forEach((key) => {
      assert.throws(() => signJwt(CLAIMS, { ...RS256, key }), { name: 'TypeError', message: KEY_REFUSAL }, String(key));
    });
    [createPublicKey(RSA.publicKey), createSecretKey(randomBytes(32)), EC.privateKey, RSA_PSS.privateKey].forEach((key, index) => {
      assert.throws(() => signJwt(CLAIMS, { ...RS256, key }), { name: 'TypeError', message: KEY_TYPE_REFUSAL }, String(index));
    });
    ['', 42, {}, ['kid']].forEach((keyId) => {
      assert.throws(() => signJwt(CLAIMS, { ...RS256, keyId }), { name: 'TypeError', message: KEY_ID_REFUSAL }, String(keyId));
    });
  });

  test('refuses a PEM whose line breaks are written as "\\n", as a value of env on one line spells them, with the failure of node:crypto as its cause', () => {
    assert.throws(() => signJwt(CLAIMS, { ...RS256, key: RSA.privateKey.replaceAll('\n', '\\n') }), (error) => {
      assert.equal(error.message, KEY_REFUSAL);
      assert.ok(error.cause instanceof Error);

      return true;
    });
  });
});

describe('signJwt: ES256', () => {
  test('signs claims with ES256 as a compact JWS: the header naming the algorithm and the type, the claims as given, and r and s of 32 bytes each, not the DER of node:crypto, which the public key checks', () => {
    const token = signJwt(VAPID_CLAIMS, ES256);
    const {
      parts,
      header,
      payload,
      input,
      signature,
    } = readParts(token);

    assert.equal(parts.length, 3);
    parts.forEach((part) => assert.match(part, PART_REGEXP));
    assert.deepEqual(header, { alg: JWT_ALGORITHM.ES256, typ: 'JWT' });
    assert.deepEqual(payload, VAPID_CLAIMS);
    assert.equal(signature.length, ES256_SIGNATURE_BYTES);
    assert.equal(isEs256Verified(token), true);
    assert.equal(verify(DIGEST, input, EC.publicKey, signature), false);
  });

  test('gives a new signature at each call, as ECDSA does, each checked alike, and with the PEM or its KeyObject; a changed claim or another key fails the check', () => {
    const tokens = [signJwt(VAPID_CLAIMS, ES256), signJwt(VAPID_CLAIMS, ES256), signJwt(VAPID_CLAIMS, { ...ES256, key: createPrivateKey(EC.privateKey) })];
    const [header, , signature] = tokens[0].split(PART_SEPARATOR);
    const longer = [header, encodePart({ ...VAPID_CLAIMS, exp: VAPID_CLAIMS.exp + 1 }), signature].join(PART_SEPARATOR);

    assert.equal(new Set(tokens).size, tokens.length);
    tokens.forEach((token, index) => assert.equal(isEs256Verified(token), true, String(index)));
    assert.equal(isEs256Verified(longer), false);
    assert.equal(isEs256Verified(tokens[0], OTHER_EC.publicKey), false);
    assert.deepEqual(readParts(signJwt(VAPID_CLAIMS, { ...ES256, keyId: 'vapid-1' })).header, { alg: JWT_ALGORITHM.ES256, typ: 'JWT', kid: 'vapid-1' });
  });

  test('checks the example token of RFC 8292 with its key k the same way: the check reads a VAPID token as a push service does', () => {
    const { header, payload, signature } = readParts(RFC_8292_TOKEN);

    assert.deepEqual(header, { typ: 'JWT', alg: JWT_ALGORITHM.ES256 });
    assert.deepEqual(payload, { aud: 'https://push.example.net', exp: 1453523768, sub: 'mailto:push@example.com' });
    assert.equal(signature.length, ES256_SIGNATURE_BYTES);
    assert.equal(isEs256Verified(RFC_8292_TOKEN, toPublicKey(RFC_8292_KEY)), true);
    assert.equal(isEs256Verified(RFC_8292_TOKEN, EC.publicKey), false);
  });

  test('refuses, before it signs, a key that is no private EC key of P-256: an RSA key, a key of P-384 or of secp256k1, a public key', () => {
    [RSA.privateKey, RSA_PSS.privateKey, EC_P384.privateKey, EC_SECP256K1.privateKey, createPublicKey(EC.publicKey)].forEach((key, index) => {
      assert.throws(() => signJwt(VAPID_CLAIMS, { ...ES256, key }), { name: 'TypeError', message: EC_KEY_REFUSAL }, String(index));
    });
    assert.throws(() => signJwt(VAPID_CLAIMS, { ...ES256, key: EC.publicKey }), { name: 'TypeError', message: KEY_REFUSAL });
  });
});

describe('isSigningKey', () => {
  test('takes a key signJwt() signs with for the algorithm, a PEM or its KeyObject, and nothing else: a key of another type, a public or a secret key, a text that is no PEM, an algorithm outside JWT_ALGORITHM', () => {
    [RSA.privateKey, createPrivateKey(RSA.privateKey)].forEach((key, index) => {
      assert.equal(isSigningKey(key, JWT_ALGORITHM.RS256), true, String(index));
    });
    [
      RSA_PSS.privateKey,
      EC.privateKey,
      RSA.publicKey,
      createPublicKey(RSA.publicKey),
      createSecretKey(randomBytes(32)),
      RSA.privateKey.replaceAll('\n', '\\n'),
      'not a key',
      '',
      null,
      undefined,
      42,
    ].forEach((key, index) => {
      assert.equal(isSigningKey(key, JWT_ALGORITHM.RS256), false, String(index));
    });
    ['HS256', 'ES384', 'rs256', undefined].forEach((algorithm) => {
      assert.equal(isSigningKey(RSA.privateKey, algorithm), false, String(algorithm));
    });
  });

  test('takes for ES256 a private EC key of P-256 alone, a PEM or its KeyObject', () => {
    [EC.privateKey, createPrivateKey(EC.privateKey)].forEach((key, index) => {
      assert.equal(isSigningKey(key, JWT_ALGORITHM.ES256), true, String(index));
    });
    [RSA.privateKey, EC_P384.privateKey, EC_SECP256K1.privateKey, EC.publicKey, createPublicKey(EC.publicKey), 'not a key'].forEach((key, index) => {
      assert.equal(isSigningKey(key, JWT_ALGORITHM.ES256), false, String(index));
    });
    assert.equal(isSigningKey(EC.privateKey, JWT_ALGORITHM.RS256), false);
  });
});

describe('decodeSigningKey', () => {
  test('gives back the PEM of a private key of the algorithm from base64url of its text, the one line env carries it in: of P-256 for ES256, of RSA for RS256, a PEM signJwt() signs with', () => {
    const pem = decodeSigningKey(encodeBase64Url(EC.privateKey), JWT_ALGORITHM.ES256);

    assert.equal(pem, EC.privateKey);
    assert.equal(decodeSigningKey(encodeBase64Url(RSA.privateKey), JWT_ALGORITHM.RS256), RSA.privateKey);
    assert.equal(isEs256Verified(signJwt(VAPID_CLAIMS, { ...ES256, key: pem })), true);
  });

  test('gives null for the base64url of a key that is no private key of the algorithm: for ES256 one of RSA, of P-384 or of secp256k1 and a public key of P-256, for RS256 one of P-256, and for an algorithm outside JWT_ALGORITHM', () => {
    [RSA.privateKey, RSA_PSS.privateKey, EC_P384.privateKey, EC_SECP256K1.privateKey, EC.publicKey].forEach((key, index) => {
      assert.equal(decodeSigningKey(encodeBase64Url(key), JWT_ALGORITHM.ES256), null, String(index));
    });
    assert.equal(decodeSigningKey(encodeBase64Url(EC.privateKey), JWT_ALGORITHM.RS256), null);
    ['HS256', 'es256', undefined].forEach((algorithm) => {
      assert.equal(decodeSigningKey(encodeBase64Url(EC.privateKey), algorithm), null, String(algorithm));
    });
  });

  test('gives null for a value that is not base64url of the text of a key: the PEM as it is, base64 with its padding, base64url with a padding or a line break in it, the base64url of a text that is no PEM, an empty value and what is not a string', () => {
    const value = encodeBase64Url(EC.privateKey);

    [
      EC.privateKey,
      Buffer.from(EC.privateKey).toString('base64'),
      `${value}=`,
      `${value.slice(0, PEM_LINE_LENGTH)}\n${value.slice(PEM_LINE_LENGTH)}`,
      encodeBase64Url('not a key'),
      '',
      null,
      undefined,
      42,
      Buffer.from(EC.privateKey),
      createPrivateKey(EC.privateKey),
    ].forEach((key, index) => {
      assert.equal(decodeSigningKey(key, JWT_ALGORITHM.ES256), null, String(index));
    });
  });
});
