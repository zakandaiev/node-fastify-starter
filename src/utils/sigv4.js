import { sortBy } from '#utils/array.js';
import { convertStringToSeconds, toUtcIso } from '#utils/date.js';
import { decodeUrlComponent, encodeUrlComponent } from '#utils/encoding.js';
import { hmac, sha256 } from '#utils/hash.js';
import { isHeaderToken } from '#utils/header.js';
import { mapKeys } from '#utils/object.js';
import {
  isNonEmptyString,
  isNumberInRange,
  isObject,
  isString,
} from '#utils/type.js';
import { isBaseUrl, isWebUrl } from '#utils/validate.js';
import { isDate } from 'node:util/types';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const KEY_PREFIX = 'AWS4';
const SCOPE_END = 'aws4_request';

export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const PRESIGN_EXPIRES_MIN_SECONDS = 1;
export const PRESIGN_EXPIRES_MAX_SECONDS = convertStringToSeconds('7d');

const USAGE = Object.freeze({
  SIGN_REQUEST: 'signRequest({ method, url, query, headers, payloadHash, credentials, region, service, date })',
  PRESIGN_URL: 'presignUrl({ method, url, query, credentials, region, service, date, expiresIn })',
});

const AMZ_HEADER = Object.freeze({
  HOST: 'host',
  AUTHORIZATION: 'authorization',
  DATE: 'x-amz-date',
  CONTENT_SHA256: 'x-amz-content-sha256',
});

const AMZ_QUERY = Object.freeze({
  ALGORITHM: 'X-Amz-Algorithm',
  CREDENTIAL: 'X-Amz-Credential',
  DATE: 'X-Amz-Date',
  EXPIRES: 'X-Amz-Expires',
  SIGNED_HEADERS: 'X-Amz-SignedHeaders',
  SIGNATURE: 'X-Amz-Signature',
});

const SIGNER_HEADERS = Object.freeze(Object.values(AMZ_HEADER));
const SIGNER_QUERY_KEYS = Object.freeze(Object.values(AMZ_QUERY).map((key) => key.toLowerCase()));

const METHOD_REGEXP = /^[A-Z]+$/;
const PAYLOAD_HASH_REGEXP = /^[\da-f]{64}$/;
const ISO_PUNCTUATION_REGEXP = /[-:]|\.\d+/g;
const WHITESPACE_RUN_REGEXP = /\s+/g;

const STRICT = Object.freeze({ isStrict: true });
const KEY_DIGEST = Object.freeze({ encoding: 'buffer' });

const LINE_BREAK = '\n';
const SPACE = ' ';
const TIME_SEPARATOR = 'T';
const SCOPE_SEPARATOR = '/';
const PATH_SEPARATOR = '/';
const QUERY_MARK = '?';
const PAIR_SEPARATOR = '&';
const VALUE_SEPARATOR = '=';
const HEADER_SEPARATOR = ':';
const SIGNED_HEADER_SEPARATOR = ';';

function assertMethod(method, usage) {
  if (!isString(method) || !METHOD_REGEXP.test(method)) {
    throw new TypeError(`${usage} requires method in upper case, such as "GET": the signature covers it as it is sent`);
  }
}

function assertPayloadHash(payloadHash, usage) {
  if (payloadHash !== UNSIGNED_PAYLOAD && !(isString(payloadHash) && PAYLOAD_HASH_REGEXP.test(payloadHash))) {
    throw new TypeError(`${usage} requires payloadHash to be the SHA-256 of the body in lower-case hex, or "${UNSIGNED_PAYLOAD}"`);
  }
}

function assertExpiresIn(expiresIn) {
  if (!Number.isInteger(expiresIn) || !isNumberInRange(expiresIn, PRESIGN_EXPIRES_MIN_SECONDS, PRESIGN_EXPIRES_MAX_SECONDS)) {
    throw new TypeError(`${USAGE.PRESIGN_URL} requires expiresIn to be whole seconds from ${PRESIGN_EXPIRES_MIN_SECONDS} to ${PRESIGN_EXPIRES_MAX_SECONDS}`);
  }
}

function readTarget(url, usage) {
  const text = url instanceof URL
    ? url.href
    : url;

  if (!isWebUrl(text)) {
    throw new TypeError(`${usage} requires url to be an http or https URL without credentials`);
  }

  const target = new URL(text);

  if (target.search || target.hash) {
    throw new TypeError(`${usage} requires url without a query or a fragment: the query is given apart, to be signed`);
  }

  return target;
}

function decodeSegments(pathname) {
  return pathname.split(PATH_SEPARATOR).map((segment) => decodeUrlComponent(segment));
}

function hasEscapedSeparator(segments) {
  return segments.some((segment) => segment.includes(PATH_SEPARATOR));
}

// Each segment is encoded once, as S3 takes it: the other services of AWS encode it twice.
function toCanonicalPath(pathname, usage) {
  const segments = decodeSegments(pathname);

  if (segments.includes(null)) {
    throw new TypeError(`${usage} requires the path of url to hold escapes of UTF-8 only`);
  }

  if (hasEscapedSeparator(segments)) {
    throw new TypeError(`${usage} requires the path of url without an escaped "/": S3 reads it as a separator`);
  }

  return segments.map((segment) => encodeUrlComponent(segment, STRICT)).join(PATH_SEPARATOR);
}

// The base of every address of a store: a path the signer refuses would fail each call, so it is refused at the start.
export function isS3Endpoint(value) {
  if (!isBaseUrl(value)) {
    return false;
  }

  const segments = decodeSegments(new URL(value).pathname);

  return !segments.includes(null) && !hasEscapedSeparator(segments);
}

function encodePairs(query) {
  return Object.entries(query).map(([key, value]) => [encodeUrlComponent(key, STRICT), encodeUrlComponent(value, STRICT)]);
}

function readQueryPairs(query, usage) {
  if (!isObject(query) || !Object.values(query).every((value) => isString(value))) {
    throw new TypeError(`${usage} requires query to be a plain object of strings`);
  }

  if (Object.keys(query).some((key) => SIGNER_QUERY_KEYS.includes(key.toLowerCase()))) {
    throw new TypeError(`${usage} requires a query without the X-Amz-* parameters of a presigned address: the signer writes them`);
  }

  return encodePairs(query);
}

// By the encoded key, then by the encoded value: a stable sort by the value first keeps that order among equal keys.
function toCanonicalQuery(pairs) {
  return sortBy(sortBy(pairs, ([, value]) => value), ([key]) => key)
    .map(([key, value]) => `${key}${VALUE_SEPARATOR}${value}`)
    .join(PAIR_SEPARATOR);
}

function readHeaders(headers, usage) {
  if (!isObject(headers) || !Object.entries(headers).every(([name, value]) => isHeaderToken(name) && isString(value))) {
    throw new TypeError(`${usage} requires headers to be a plain object of strings under header names`);
  }

  const named = mapKeys(headers, (name) => name.toLowerCase());

  if (SIGNER_HEADERS.some((name) => Object.hasOwn(named, name))) {
    throw new TypeError(`${usage} requires headers without ${SIGNER_HEADERS.join(', ')}: fetch() writes the host from the address, the signer the rest`);
  }

  return named;
}

function toCanonicalValue(value) {
  return value.trim().replace(WHITESPACE_RUN_REGEXP, SPACE);
}

function readCanonicalHeaders(headers) {
  const entries = sortBy(Object.entries(headers), ([name]) => name);

  return {
    canonical: entries.map(([name, value]) => `${name}${HEADER_SEPARATOR}${toCanonicalValue(value)}${LINE_BREAK}`).join(''),
    signedHeaders: entries.map(([name]) => name).join(SIGNED_HEADER_SEPARATOR),
  };
}

// Printable ASCII without a space or "/": each part rides in the credential scope, which "/" divides.
export function isCredentialScopePart(value) {
  return isHeaderToken(value) && !value.includes(SCOPE_SEPARATOR);
}

function readAmzDate(date, usage) {
  const iso = isDate(date)
    ? toUtcIso(date)
    : null;

  if (iso === null) {
    throw new TypeError(`${usage} requires date to be a valid Date within the years 0 to 9999`);
  }

  return iso.replace(ISO_PUNCTUATION_REGEXP, '');
}

function readSigning(credentials, { region, service, date }, usage) {
  if (!isObject(credentials) || !isCredentialScopePart(credentials.accessKeyId) || !isNonEmptyString(credentials.secretAccessKey)) {
    throw new TypeError(`${usage} requires credentials with an accessKeyId of printable ASCII without spaces or "/" and a non-empty secretAccessKey`);
  }

  if (!isCredentialScopePart(region) || !isCredentialScopePart(service)) {
    throw new TypeError(`${usage} requires region and service of printable ASCII without spaces or "/", such as "us-east-1" and "s3"`);
  }

  const amzDate = readAmzDate(date, usage);
  const [dateStamp] = amzDate.split(TIME_SEPARATOR);
  const scopeParts = [dateStamp, region, service, SCOPE_END];
  const scope = scopeParts.join(SCOPE_SEPARATOR);

  return {
    amzDate,
    scope,
    credential: `${credentials.accessKeyId}${SCOPE_SEPARATOR}${scope}`,
    key: scopeParts.reduce((key, part) => hmac(part, key, KEY_DIGEST), `${KEY_PREFIX}${credentials.secretAccessKey}`),
  };
}

function signCanonicalRequest(signing, request) {
  const { canonical, signedHeaders } = readCanonicalHeaders(request.headers);
  const canonicalRequest = [request.method, request.path, request.query, canonical, signedHeaders, request.payloadHash].join(LINE_BREAK);
  const stringToSign = [ALGORITHM, signing.amzDate, signing.scope, sha256(canonicalRequest)].join(LINE_BREAK);

  return { signedHeaders, signature: hmac(stringToSign, signing.key) };
}

// The path and the query as the canonical request writes them: what is sent is exactly what was signed.
function toAddress(target, path, query) {
  return query
    ? `${target.origin}${path}${QUERY_MARK}${query}`
    : `${target.origin}${path}`;
}

function toAuthorization(signing, { signedHeaders, signature }) {
  return `${ALGORITHM} Credential=${signing.credential}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export function signRequest({
  method,
  url,
  query = {},
  headers = {},
  payloadHash,
  credentials,
  region,
  service,
  date,
} = {}) {
  assertMethod(method, USAGE.SIGN_REQUEST);
  assertPayloadHash(payloadHash, USAGE.SIGN_REQUEST);

  const target = readTarget(url, USAGE.SIGN_REQUEST);
  const path = toCanonicalPath(target.pathname, USAGE.SIGN_REQUEST);
  const canonicalQuery = toCanonicalQuery(readQueryPairs(query, USAGE.SIGN_REQUEST));
  const signing = readSigning(credentials, { region, service, date }, USAGE.SIGN_REQUEST);
  const sentHeaders = {
    ...readHeaders(headers, USAGE.SIGN_REQUEST),
    [AMZ_HEADER.DATE]: signing.amzDate,
    [AMZ_HEADER.CONTENT_SHA256]: payloadHash,
  };
  const signed = signCanonicalRequest(signing, {
    method,
    path,
    query: canonicalQuery,
    headers: { ...sentHeaders, [AMZ_HEADER.HOST]: target.host },
    payloadHash,
  });

  return {
    url: toAddress(target, path, canonicalQuery),
    headers: { ...sentHeaders, [AMZ_HEADER.AUTHORIZATION]: toAuthorization(signing, signed) },
  };
}

export function presignUrl({
  method,
  url,
  query = {},
  credentials,
  region,
  service,
  date,
  expiresIn,
} = {}) {
  assertMethod(method, USAGE.PRESIGN_URL);
  assertExpiresIn(expiresIn);

  const target = readTarget(url, USAGE.PRESIGN_URL);
  const path = toCanonicalPath(target.pathname, USAGE.PRESIGN_URL);
  const pairs = readQueryPairs(query, USAGE.PRESIGN_URL);
  const signing = readSigning(credentials, { region, service, date }, USAGE.PRESIGN_URL);
  const canonicalQuery = toCanonicalQuery([...pairs, ...encodePairs({
    [AMZ_QUERY.ALGORITHM]: ALGORITHM,
    [AMZ_QUERY.CREDENTIAL]: signing.credential,
    [AMZ_QUERY.DATE]: signing.amzDate,
    [AMZ_QUERY.EXPIRES]: String(expiresIn),
    [AMZ_QUERY.SIGNED_HEADERS]: AMZ_HEADER.HOST,
  })]);
  const { signature } = signCanonicalRequest(signing, {
    method,
    path,
    query: canonicalQuery,
    headers: { [AMZ_HEADER.HOST]: target.host },
    payloadHash: UNSIGNED_PAYLOAD,
  });

  return toAddress(target, path, `${canonicalQuery}${PAIR_SEPARATOR}${AMZ_QUERY.SIGNATURE}${VALUE_SEPARATOR}${signature}`);
}
