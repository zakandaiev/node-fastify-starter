import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import { compact } from '#utils/object.js';
import { isNonEmptyString, isObject } from '#utils/type.js';
import { createPrivateKey, sign } from 'node:crypto';
import { isKeyObject } from 'node:util/types';

const TOKEN_TYPE = 'JWT';
const PART_SEPARATOR = '.';
const PRIVATE_KEY_TYPE = 'private';
const UTF8 = 'utf8';

export const JWT_ALGORITHM = Object.freeze({
  RS256: 'RS256',
  ES256: 'ES256',
});

// The digest and the key each one signs with: node:crypto pads an "rsa" key as PKCS#1 v1.5, which is RS256, and an
// "rsa-pss" one as PSS, which is not. An ECDSA signature of a JWT is r and s side by side (RFC 7518), not the DER that
// node:crypto writes by default.
const SIGNERS = Object.freeze({
  [JWT_ALGORITHM.RS256]: Object.freeze({ digest: 'sha256', keyType: 'rsa', keyName: 'rsa key' }),
  [JWT_ALGORITHM.ES256]: Object.freeze({
    digest: 'sha256',
    keyType: 'ec',
    namedCurve: 'prime256v1',
    dsaEncoding: 'ieee-p1363',
    keyName: 'ec key of P-256',
  }),
});

const SIGNATURE = 'signJwt(claims, { algorithm, key, keyId })';

function encodePart(value) {
  return encodeBase64Url(JSON.stringify(value));
}

function readPrivateKey(key) {
  try {
    return isKeyObject(key)
      ? key
      : createPrivateKey(key);
  } catch (cause) {
    throw new TypeError(`${SIGNATURE} requires key to be a private key: a KeyObject or a PEM`, { cause });
  }
}

function isKeyOf(signer, key) {
  return key.type === PRIVATE_KEY_TYPE
    && key.asymmetricKeyType === signer.keyType
    && (signer.namedCurve === undefined || key.asymmetricKeyDetails.namedCurve === signer.namedCurve);
}

function assertKeyOf(signer, key) {
  if (!isKeyOf(signer, key)) {
    throw new TypeError(`${SIGNATURE} requires a private ${signer.keyName} for its algorithm`);
  }

  return key;
}

export function isSigningKey(key, algorithm) {
  if (!Object.hasOwn(SIGNERS, algorithm)) {
    return false;
  }

  try {
    return isKeyOf(SIGNERS[algorithm], readPrivateKey(key));
  } catch {
    return false;
  }
}

// A PEM key of env, as base64url of its text: one line, which a compose file takes as it is, where the line breaks of the
// PEM would not survive. Null for a value that is no private key of the algorithm.
export function decodeSigningKey(value, algorithm) {
  const bytes = decodeBase64Url(value);
  const pem = bytes === null
    ? null
    : bytes.toString(UTF8);

  return isNonEmptyString(pem) && isSigningKey(pem, algorithm)
    ? pem
    : null;
}

// The claims go as they are given: the times of iat and exp are the caller's.
export function signJwt(claims, { algorithm, key, keyId = null } = {}) {
  if (!isObject(claims)) {
    throw new TypeError(`${SIGNATURE} requires the claims as a plain object`);
  }

  if (!Object.hasOwn(SIGNERS, algorithm)) {
    throw new TypeError(`${SIGNATURE} requires an algorithm of JWT_ALGORITHM: ${Object.values(JWT_ALGORITHM).join(', ')}`);
  }

  if (keyId !== null && !isNonEmptyString(keyId)) {
    throw new TypeError(`${SIGNATURE} requires keyId to be a non-empty string or null`);
  }

  const signer = SIGNERS[algorithm];
  const privateKey = assertKeyOf(signer, readPrivateKey(key));
  const input = [encodePart(compact({ alg: algorithm, typ: TOKEN_TYPE, kid: keyId })), encodePart(claims)].join(PART_SEPARATOR);
  const signature = sign(signer.digest, Buffer.from(input), { key: privateKey, dsaEncoding: signer.dsaEncoding });

  return [input, encodeBase64Url(signature)].join(PART_SEPARATOR);
}
