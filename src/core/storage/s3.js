import { getContext } from '#core/context/index.js';
import {
  fetchUpstream,
  findUpstreamError,
  toUpstreamAppError,
  UpstreamError,
} from '#core/http/index.js';
import {
  assertListOptions,
  assertStorageBytes,
  assertStorageKey,
  STORAGE_OPERATION,
  STORAGE_SIGNATURE,
  toStorageError,
} from '#core/storage/adapter.js';
import { toContentDisposition } from '#core/storage/disposition.js';
import { isStorageKey } from '#core/storage/key.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import {
  convertStringToSeconds,
  fromUnixSeconds,
  isPositiveDuration,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { mimeFromExt } from '#utils/mime.js';
import { compact } from '#utils/object.js';
import {
  isCredentialScopePart,
  isS3Endpoint,
  PRESIGN_EXPIRES_MAX_SECONDS,
  presignUrl,
  signRequest,
} from '#utils/sigv4.js';
import { convertStringToBytes, decodeXmlEntities } from '#utils/string.js';
import { isNonEmptyString, isNumberInRange, isObject } from '#utils/type.js';
import { isS3Bucket, isS3Region } from '#utils/validate.js';
import nodePath from 'node:path';

const FACTORY_SIGNATURE = 'createS3Storage({ s3, maxAge, urlTtl, timeout })';

const DURATION_KEYS = Object.freeze(['maxAge', 'urlTtl', 'timeout']);

// No message quotes the value it refuses, as one of them is the secret. A setting is refused by the name of the check env
// runs on its variable: the message of env tells the rule, and a rule retold here would drift from it.
const SETTING_CHECKS = Object.freeze([
  ['endpoint', isS3Endpoint, 'APP_S3_ENDPOINT'],
  ['region', isS3Region, 'APP_S3_REGION'],
  ['bucket', isS3Bucket, 'APP_S3_BUCKET'],
  ['accessKeyId', isCredentialScopePart, 'APP_S3_ACCESS_KEY_ID'],
]);

const S3_SERVICE = 's3';
const EMPTY_PAYLOAD_HASH = sha256('');
const PATH_SEPARATOR = '/';

// A put of a key that holds an object fails with 412: a key is never written over.
const ANY_OBJECT = '*';

const DELETED_STATUSES = Object.freeze([HTTP_STATUS.OK, HTTP_STATUS.NO_CONTENT]);
const MISSING_KEY_CODE = 'NoSuchKey';

// The most keys a page of ListObjectsV2 holds, of up to 1024 bytes each.
const LIST_PAGE_MAX_KEYS = 1000;
const KEY_MAX_BYTES = 1024;
// A full page of the longest keys: XML writes a byte as up to six ("&quot;"), and the rest of an entry takes less than a
// kilobyte. The ceiling of config.http is for the answer of an API, far below it.
const ESCAPED_BYTE_MAX_LENGTH = 6;
const ENTRY_REST_MAX_BYTES = 1024;
const LIST_PAGE_MAX_BYTES = LIST_PAGE_MAX_KEYS * (KEY_MAX_BYTES * ESCAPED_BYTE_MAX_LENGTH + ENTRY_REST_MAX_BYTES);
const LIST_TYPE = '2';
const LIST_PARAM = Object.freeze({
  TYPE: 'list-type',
  MAX_KEYS: 'max-keys',
  START_AFTER: 'start-after',
  CONTINUATION_TOKEN: 'continuation-token',
});
const TRUNCATED = Object.freeze({ YES: 'true', NO: 'false' });

const XML_ELEMENT = Object.freeze({
  CODE: 'Code',
  KEY: 'Key',
  IS_TRUNCATED: 'IsTruncated',
  NEXT_CONTINUATION_TOKEN: 'NextContinuationToken',
});
const XML_ELEMENT_REGEXPS = Object.freeze(Object.fromEntries(
  Object.values(XML_ELEMENT).map((name) => [name, new RegExp(`<${name}>([^<]*)</${name}>`, 'g')]),
));

// The code of a failure is a word of S3's own: anything else in its place stays out of the message.
const ERROR_CODE_REGEXP = /^[A-Za-z0-9.]{1,64}$/;
const STATUS_REASON = 'HTTP';

// An address is signed at the start of a window of half its life: every process gives the same one for a key until the
// window ends, and the browser keeps its copy. A window is a whole second at least.
const WINDOWS_PER_URL_TTL = 2;
const URL_TTL_MIN_SECONDS = WINDOWS_PER_URL_TTL;

function assertSettings(s3) {
  if (!isObject(s3)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires s3, the settings { endpoint, region, bucket, accessKeyId, secretAccessKey } of config.upload.storage`);
  }

  const failed = SETTING_CHECKS.find(([name, check]) => !check(s3[name]));

  if (failed !== undefined) {
    const [name, check, variable] = failed;

    throw new TypeError(`${FACTORY_SIGNATURE} requires s3.${name} to pass ${check.name}(), the check of ${variable}`);
  }

  if (!isNonEmptyString(s3.secretAccessKey)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires s3.secretAccessKey to be a non-empty string`);
  }
}

function assertDurationOptions(durations) {
  if (!DURATION_KEYS.every((key) => isPositiveDuration(durations[key]))) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires ${DURATION_KEYS.join(', ')} to be durations above zero, such as "30s"`);
  }

  const urlTtlSeconds = convertStringToSeconds(durations.urlTtl);

  if (!Number.isInteger(urlTtlSeconds) || !isNumberInRange(urlTtlSeconds, URL_TTL_MIN_SECONDS, PRESIGN_EXPIRES_MAX_SECONDS)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires urlTtl in whole seconds from ${URL_TTL_MIN_SECONDS}s to ${PRESIGN_EXPIRES_MAX_SECONDS}s, the longest life SigV4 signs an address for`);
  }
}

// Whole seconds rounded down, as the route of the local driver writes them.
function toCacheControl(maxAge) {
  return `public, max-age=${Math.floor(convertStringToSeconds(maxAge))}, immutable`;
}

function toObjectUrl(state, key) {
  return `${state.bucketUrl}${PATH_SEPARATOR}${key}`;
}

function toPayloadHash(body) {
  return body === undefined
    ? EMPTY_PAYLOAD_HASH
    : sha256(body);
}

function readElements(xml, name) {
  return Array.from(xml.matchAll(XML_ELEMENT_REGEXPS[name]), ([, value]) => decodeXmlEntities(value));
}

function readText(result) {
  return result.bytes.toString();
}

function readErrorCode(result) {
  const [code] = readElements(readText(result), XML_ELEMENT.CODE);

  return code !== undefined && ERROR_CODE_REGEXP.test(code)
    ? code
    : null;
}

// The call is named by its service, method and status alone: its address holds the key.
function toAnswerFailure(failure, method, result) {
  return toUpstreamAppError(new UpstreamError(failure, { service: S3_SERVICE, method, status: result.status }));
}

function toStatusError(operation, method, result) {
  const reason = readErrorCode(result) ?? `${STATUS_REASON} ${result.status}`;

  return toStorageError(operation, reason, toAnswerFailure(UPSTREAM_FAILURE.STATUS, method, result));
}

function toWayError(operation, error) {
  const upstreamError = findUpstreamError(error);

  return upstreamError === null
    ? error
    : toStorageError(operation, upstreamError.reason, error);
}

// HEAD has no body to tell a missing key from a missing bucket by: a 404 without a code is a missing key.
function isMissingKey(result) {
  if (result.status !== HTTP_STATUS.NOT_FOUND) {
    return false;
  }

  const code = readErrorCode(result);

  return code === null || code === MISSING_KEY_CODE;
}

async function send(state, operation, {
  method,
  url: target,
  query,
  headers,
  body,
  maxBytes,
}) {
  const signed = signRequest({
    method,
    url: target,
    query,
    headers,
    payloadHash: toPayloadHash(body),
    credentials: state.credentials,
    region: state.region,
    service: S3_SERVICE,
    date: nowUtc(),
  });

  try {
    return await fetchUpstream(signed.url, {
      service: S3_SERVICE,
      method,
      headers: signed.headers,
      body,
      timeout: state.timeout,
      maxBytes,
      isBinary: true,
    });
  } catch (error) {
    throw toWayError(operation, error);
  }
}

function toPutHeaders(state, key) {
  const extension = nodePath.extname(key).slice(1);

  return {
    [HEADER.CONTENT_TYPE]: mimeFromExt(extension),
    [HEADER.CACHE_CONTROL]: state.cacheControl,
    [HEADER.CONTENT_DISPOSITION]: toContentDisposition(extension),
    [HEADER.IF_NONE_MATCH]: ANY_OBJECT,
  };
}

async function put(state, key, bytes) {
  assertStorageKey(key, STORAGE_SIGNATURE.PUT);
  assertStorageBytes(bytes);

  const result = await send(state, STORAGE_OPERATION.WRITE, {
    method: HTTP_METHOD.PUT,
    url: toObjectUrl(state, key),
    headers: toPutHeaders(state, key),
    body: bytes,
  });

  if (result.status !== HTTP_STATUS.OK) {
    throw toStatusError(STORAGE_OPERATION.WRITE, HTTP_METHOD.PUT, result);
  }
}

// The body is held whole, as a file on the disk is read: no larger than the largest file the app stores.
async function get(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.GET);

  const { config } = getContext();
  const result = await send(state, STORAGE_OPERATION.READ, {
    method: HTTP_METHOD.GET,
    url: toObjectUrl(state, key),
    maxBytes: convertStringToBytes(config.upload.maxFileSize),
  });

  if (result.status === HTTP_STATUS.OK) {
    return result.bytes;
  }

  if (isMissingKey(result)) {
    return null;
  }

  throw toStatusError(STORAGE_OPERATION.READ, HTTP_METHOD.GET, result);
}

// S3 answers 204 to the delete of a key that holds nothing as well.
async function remove(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.DELETE);

  const result = await send(state, STORAGE_OPERATION.DELETE, { method: HTTP_METHOD.DELETE, url: toObjectUrl(state, key) });

  if (DELETED_STATUSES.includes(result.status)) {
    return true;
  }

  if (isMissingKey(result)) {
    return false;
  }

  throw toStatusError(STORAGE_OPERATION.DELETE, HTTP_METHOD.DELETE, result);
}

async function exists(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.EXISTS);

  const result = await send(state, STORAGE_OPERATION.CHECK, { method: HTTP_METHOD.HEAD, url: toObjectUrl(state, key) });

  if (result.status === HTTP_STATUS.OK) {
    return true;
  }

  if (isMissingKey(result)) {
    return false;
  }

  throw toStatusError(STORAGE_OPERATION.CHECK, HTTP_METHOD.HEAD, result);
}

// Every page asks for the most S3 gives: one that asked for the few keys still missing would go through the objects of
// other names that few at a time.
function toListQuery({ after, token }) {
  return compact({
    [LIST_PARAM.TYPE]: LIST_TYPE,
    [LIST_PARAM.MAX_KEYS]: String(LIST_PAGE_MAX_KEYS),
    [LIST_PARAM.START_AFTER]: token === null
      ? after
      : null,
    [LIST_PARAM.CONTINUATION_TOKEN]: token,
  });
}

// A page that says it is cut short must name a new place to go on from: the same token again would page for ever.
function readPage(xml, token) {
  const [isTruncated] = readElements(xml, XML_ELEMENT.IS_TRUNCATED);
  const [nextToken = ''] = readElements(xml, XML_ELEMENT.NEXT_CONTINUATION_TOKEN);

  if (isTruncated === TRUNCATED.NO) {
    return { keys: readElements(xml, XML_ELEMENT.KEY), nextToken: null };
  }

  return isTruncated === TRUNCATED.YES && nextToken !== '' && nextToken !== token
    ? { keys: readElements(xml, XML_ELEMENT.KEY), nextToken }
    : null;
}

function isListed(key, after) {
  return isStorageKey(key) && (after === null || key > after);
}

// The signal is read before each page: one under way ends within the timeout of the section.
async function readPages(state, listing) {
  listing.signal?.throwIfAborted();

  const result = await send(state, STORAGE_OPERATION.LIST, {
    method: HTTP_METHOD.GET,
    url: state.bucketUrl,
    query: toListQuery(listing),
    maxBytes: LIST_PAGE_MAX_BYTES,
  });

  if (result.status !== HTTP_STATUS.OK) {
    throw toStatusError(STORAGE_OPERATION.LIST, HTTP_METHOD.GET, result);
  }

  const page = readPage(readText(result), listing.token);

  if (page === null) {
    const invalid = UPSTREAM_FAILURE.INVALID_ANSWER;

    throw toStorageError(STORAGE_OPERATION.LIST, invalid, toAnswerFailure(invalid, HTTP_METHOD.GET, result));
  }

  const keys = [...listing.keys, ...page.keys.filter((key) => isListed(key, listing.after))].slice(0, listing.limit);

  return keys.length === listing.limit || page.nextToken === null
    ? keys
    : readPages(state, { ...listing, keys, token: page.nextToken });
}

// A bucket may hold objects of other names, which max-keys counts too: pages are read until limit keys of the store
// are found or the bucket ends.
async function list(state, { after = null, limit, signal } = {}) {
  assertListOptions({ after, limit, signal });

  return readPages(state, {
    after,
    limit,
    signal,
    keys: [],
    token: null,
  });
}

function readWindowStart(windowSeconds) {
  const seconds = toUnixSeconds(nowUtc());

  return fromUnixSeconds(Math.floor(seconds / windowSeconds) * windowSeconds);
}

function url(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.URL);

  return presignUrl({
    method: HTTP_METHOD.GET,
    url: toObjectUrl(state, key),
    credentials: state.credentials,
    region: state.region,
    service: S3_SERVICE,
    date: readWindowStart(state.urlWindowSeconds),
    expiresIn: state.urlTtlSeconds,
  });
}

// Path-style addresses only, ${endpoint}/${bucket}/${key}: AWS, R2 and MinIO all take them, and a bucket needs no name in
// the DNS of its own.
export function createS3Storage({
  s3,
  maxAge,
  urlTtl,
  timeout,
} = {}) {
  assertSettings(s3);
  assertDurationOptions({ maxAge, urlTtl, timeout });

  const urlTtlSeconds = convertStringToSeconds(urlTtl);
  const state = Object.freeze({
    bucketUrl: `${s3.endpoint}${PATH_SEPARATOR}${s3.bucket}`,
    region: s3.region,
    credentials: Object.freeze({ accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey }),
    cacheControl: toCacheControl(maxAge),
    urlTtlSeconds,
    urlWindowSeconds: Math.floor(urlTtlSeconds / WINDOWS_PER_URL_TTL),
    timeout,
  });

  return Object.freeze({
    put: put.bind(null, state),
    get: get.bind(null, state),
    delete: remove.bind(null, state),
    exists: exists.bind(null, state),
    list: list.bind(null, state),
    url: url.bind(null, state),
  });
}
