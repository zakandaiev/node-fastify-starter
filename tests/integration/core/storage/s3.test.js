import { toStorageKey } from '#core/storage/key.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { findLogLines, forgetLines } from '#root/tests/helper/log.js';
import { toStorageKeyAt } from '#root/tests/helper/multipart.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { createSilentServer } from '#root/tests/helper/redis.js';
import {
  assertCutBySection,
  createBucketName,
  createTestBucket,
  openS3Storage,
  readElements,
  readObject,
  toMinioSettings,
} from '#root/tests/helper/s3.js';
import { describeStorageContract } from '#root/tests/helper/storage-contract.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { UUID_LENGTH } from '#utils/id.js';
import { randomToken } from '#utils/random.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const testBucket = await createTestBucket();

const LOOPBACK = '127.0.0.1';
const UPSTREAM_MESSAGE = 'Upstream request';

const BYTES = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 bytes', 'latin1');

const CACHE_FOR_GOOD = 'public, max-age=31536000, immutable';
const STORED_HEADERS = Object.freeze([
  ['webp', 'image/webp', 'inline'],
  ['jpg', 'image/jpeg', 'inline'],
  ['png', 'image/png', 'inline'],
  ['pdf', 'application/pdf', 'attachment'],
  ['gif', 'image/gif', 'attachment'],
]);

// Far past the 7 days of urlTtl and the half of them its window may start before.
const LONG_AGO_MS = convertStringToMs('30d');

const SHORT_TIMEOUT = '0.5s';

// More than the bucket of the listing holds: the listing reads it to its end.
const LONG_LIMIT = 20;

const LIST_PAGE_MAX_KEYS = 1000;
// One more key than a page of ListObjectsV2 holds: the listing must go on with the continuation token of MinIO.
const OVER_A_PAGE = LIST_PAGE_MAX_KEYS + 1;

const CODE_ELEMENT = 'Code';
const HEX_DIGEST_REGEXP = /[\da-f]{64}/;
const SIGNER_REGEXP = /AWS4|Signature|Credential|x-amz/i;
const MASKED_VALUE = '***';

// Each method on a key, named by its work: assertFailures() takes the reason of each in this order.
const CALLS = Object.freeze([
  ['write a file', (storage, key) => storage.put(key, BYTES)],
  ['read a file', (storage, key) => storage.get(key)],
  ['delete a file', (storage, key) => storage.delete(key)],
  ['check a file', (storage, key) => storage.exists(key)],
  ['list the files', (storage, key) => storage.list({ after: key, limit: 1 })],
]);

async function openContractStore(t) {
  const store = await testBucket.openStore(t);

  return { storage: store.storage, placeForeign: (name) => store.placeObject(name) };
}

function readStoredHeaders(headers) {
  return [headers.get(HEADER.CONTENT_TYPE), headers.get(HEADER.CACHE_CONTROL), headers.get(HEADER.CONTENT_DISPOSITION)];
}

// The signature is the last parameter presignUrl() writes: its last digit, another one.
function changeSignature(address) {
  return `${address.slice(0, -1)}${address.endsWith('0') ? '1' : '0'}`;
}

async function readAnswer(response) {
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
}

// A list call and the number of pages of ListObjectsV2 it has read, each a call of its own in the log.
async function listCounted(store, options) {
  forgetLines(store.sink);

  const keys = await store.storage.list(options);

  return [keys, findLogLines(store.sink, UPSTREAM_MESSAGE).length];
}

// Every method on two keys: a failure reads the same for both and names neither.
async function failEveryCall(storage) {
  const keys = [toStorageKey('webp'), toStorageKey('pdf')];
  const outcomes = await Promise.allSettled(keys.flatMap((key) => CALLS.map(([, call]) => call(storage, key))));

  return { keys, outcomes };
}

function describeOutcome(outcome) {
  return outcome.status === 'fulfilled'
    ? outcome.value
    : outcome.reason.message;
}

// A plain Error, so a route answers 500, whose text holds no key, bucket, address or secret: an alert repeats for each.
function assertFailures({ keys, outcomes }, reasons, hidden) {
  const expected = CALLS.map(([operation], index) => (reasons[index] === false
    ? false
    : `Storage failed to ${operation}: ${reasons[index]}`));

  assert.deepEqual(outcomes.map((outcome) => describeOutcome(outcome)), [...expected, ...expected]);
  outcomes.filter((outcome) => outcome.status === 'rejected').forEach(({ reason }) => {
    assert.equal(reason.constructor, Error);
    [...keys, ...hidden].forEach((piece) => assert.equal(reason.message.includes(piece), false, piece));
  });
}

// The log names a call by its service, method, address and status: the values of its query are masked, and nothing of
// the signature is there.
function assertCleanLog(sink, secrets) {
  const lines = findLogLines(sink, UPSTREAM_MESSAGE);
  const text = JSON.stringify(sink.lines);

  assert.ok(lines.length > 0);
  lines.forEach(({ upstream }) => {
    assert.equal(upstream.service, 's3');
    [...new URL(upstream.url).searchParams.values()].forEach((value) => assert.equal(value, MASKED_VALUE, upstream.url));
  });
  secrets.forEach((secret) => assert.equal(text.includes(secret), false, secret));
  assert.doesNotMatch(text, HEX_DIGEST_REGEXP);
  assert.doesNotMatch(text, SIGNER_REGEXP);
}

describeStorageContract('the S3 driver on MinIO', { skip: testBucket.skip, open: openContractStore });

describe('a file in S3', { skip: testBucket.skip }, () => {
  test('is stored with the type of its extension, a cache policy for good and the disposition of the shared rule: inline for webp, jpg and png, attachment for pdf and gif', async () => {
    const { storage } = openS3Storage(testBucket.s3);
    const keys = STORED_HEADERS.map(([extension]) => toStorageKey(extension));

    await Promise.all(keys.map((key) => storage.put(key, BYTES)));

    const answers = await Promise.all(keys.map((key) => readObject(testBucket.bucket, key, HTTP_METHOD.HEAD)));

    assert.deepEqual(
      answers.map(({ status, headers }) => [status, ...readStoredHeaders(headers)]),
      STORED_HEADERS.map(([, type, disposition]) => [HTTP_STATUS.OK, type, CACHE_FOR_GOOD, disposition]),
    );
  });

  test('is read by plain fetch() at the address url() signs, with the headers it was stored with, and an address with a changed signature is refused with 403', async () => {
    const { storage } = openS3Storage(testBucket.s3);
    const key = toStorageKey('webp');

    await storage.put(key, BYTES);

    const address = storage.url(key);
    const [read, changed] = await Promise.all([fetch(address), fetch(changeSignature(address))].map(async (response) => readAnswer(await response)));

    assert.deepEqual([read.status, ...readStoredHeaders(read.headers)], [HTTP_STATUS.OK, 'image/webp', CACHE_FOR_GOOD, 'inline']);
    assert.deepEqual(read.bytes, BYTES);
    assert.deepEqual([changed.status, ...readElements(changed.bytes.toString(), CODE_ELEMENT)], [HTTP_STATUS.FORBIDDEN, 'SignatureDoesNotMatch']);
  });

  test('is refused with 403 at an address signed in a window long past, whose life is over', async (t) => {
    const { storage } = openS3Storage(testBucket.s3);
    const key = toStorageKey('png');

    await storage.put(key, BYTES);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - LONG_AGO_MS });

    const address = storage.url(key);

    t.mock.timers.reset();

    const expired = await readAnswer(await fetch(address));
    const fresh = await readAnswer(await fetch(storage.url(key)));

    assert.deepEqual([expired.status, ...readElements(expired.bytes.toString(), CODE_ELEMENT)], [HTTP_STATUS.FORBIDDEN, 'AccessDenied']);
    assert.deepEqual([fresh.status, fresh.bytes], [HTTP_STATUS.OK, BYTES]);
  });
});

describe('a listing of S3', { skip: testBucket.skip }, () => {
  test('lists past the objects of other names, which max-keys counts too, in one page of ListObjectsV2 for a bucket this small whatever the limit: an upper-case twin, another type of a key, a folder and a note', async (t) => {
    const store = await testBucket.openStore(t);
    const startMs = Date.now();
    const keys = ['webp', 'png', 'pdf', 'jpg'].map((extension, index) => toStorageKeyAt(startMs + index, extension));
    const [first, second, third, last] = keys;
    const twin = `${first.slice(0, UUID_LENGTH).toUpperCase()}${first.slice(UUID_LENGTH)}`;
    const otherType = `${second.slice(0, UUID_LENGTH)}.exe`;
    const nested = `folder/${second}`;
    const note = 'notes.txt';

    await Promise.all(keys.map((key) => store.storage.put(key, BYTES)));
    await Promise.all([twin, otherType, nested, note].map((name) => store.placeObject(name)));

    assert.deepEqual(await store.listNames(), [twin, first, otherType, second, third, last, nested, note]);

    const listings = await mapSeries([
      { limit: 1 },
      { after: first, limit: 1 },
      { after: second, limit: 1 },
      { limit: keys.length },
      { limit: LONG_LIMIT },
    ], (options) => listCounted(store, options));

    assert.deepEqual(listings, [
      [[first], 1],
      [[second], 1],
      [[third], 1],
      [keys, 1],
      [keys, 1],
    ]);
    assert.deepEqual(await store.storage.list({ after: last, limit: 1 }), []);
  });

  test('goes on past a full page with the continuation token of MinIO, the keys in order across the pages', async (t) => {
    const store = await testBucket.openStore(t);
    const startMs = Date.now();
    const keys = Array.from({ length: OVER_A_PAGE }, (unused, index) => toStorageKeyAt(startMs + index, 'png'));

    await store.placeObjects(keys);

    const listings = await mapSeries([
      { limit: OVER_A_PAGE },
      { after: keys.at(-3), limit: OVER_A_PAGE },
    ], (options) => listCounted(store, options));

    assert.deepEqual(listings, [
      [keys, 2],
      [keys.slice(-2), 1],
    ]);
  });
});

describe('a failure of S3', { skip: testBucket.skip }, () => {
  test('under a wrong secret is SignatureDoesNotMatch, and the status of a HEAD, which has no body to say it', async () => {
    const secret = `wrong-${randomToken()}`;
    const { storage, sink } = openS3Storage(toMinioSettings(testBucket.bucket, { secretAccessKey: secret }));

    assertFailures(await failEveryCall(storage), [
      'SignatureDoesNotMatch',
      'SignatureDoesNotMatch',
      'SignatureDoesNotMatch',
      'HTTP 403',
      'SignatureDoesNotMatch',
    ], [testBucket.bucket, secret]);
    assertCleanLog(sink, [secret]);
  });

  test('on a bucket that is not there is NoSuchBucket, and exists() finds nothing there', async () => {
    const bucket = createBucketName();
    const { storage } = openS3Storage(toMinioSettings(bucket));

    assertFailures(await failEveryCall(storage), ['NoSuchBucket', 'NoSuchBucket', 'NoSuchBucket', false, 'NoSuchBucket'], [bucket]);
  });

  test('at a port that is closed is network', async () => {
    const endpoint = `http://${LOOPBACK}:${await getFreePort()}`;
    const { storage } = openS3Storage(toMinioSettings(testBucket.bucket, { endpoint }));

    assertFailures(await failEveryCall(storage), Array(CALLS.length).fill('network'), [testBucket.bucket, endpoint]);
  });

  test('at a server that never answers is timeout, cut at the timeout of the section rather than the longer one of config.http', async (t) => {
    const { port } = await createSilentServer(t);
    const endpoint = `http://${LOOPBACK}:${port}`;
    const { storage, config } = openS3Storage(toMinioSettings(testBucket.bucket, { endpoint }), { storage: { timeout: SHORT_TIMEOUT } });
    const failures = await failEveryCall(storage);

    assertFailures(failures, Array(CALLS.length).fill('timeout'), [testBucket.bucket, endpoint]);
    failures.outcomes.forEach(({ reason }) => assertCutBySection(reason, { sectionTimeout: SHORT_TIMEOUT, httpTimeout: config.http.timeout }));
  });
});

describe('the log of S3', { skip: testBucket.skip }, () => {
  test('names each call by its service, method, address and status, with the values of its query masked, and holds no secret, access key, signature or hash', async (t) => {
    const store = await testBucket.openStore(t);
    const keys = [toStorageKey('webp'), toStorageKey('png')];

    await Promise.all(keys.map((key) => store.storage.put(key, BYTES)));
    await store.placeObject(`${keys[1].slice(0, UUID_LENGTH)}.exe`);
    await store.storage.get(keys[0]);
    await store.storage.exists(keys[1]);
    await store.storage.list({ after: keys[0], limit: 1 });
    await store.storage.list({ limit: 1 });
    await store.storage.delete(keys[0]);
    await assert.rejects(store.storage.put(keys[1], BYTES), { message: 'Storage failed to write a file: PreconditionFailed' });

    assert.deepEqual(findLogLines(store.sink, UPSTREAM_MESSAGE).map(({ upstream }) => [upstream.method, upstream.status]), [
      ['PUT', 200],
      ['PUT', 200],
      ['GET', 200],
      ['HEAD', 200],
      ['GET', 200],
      ['GET', 200],
      ['DELETE', 204],
      ['PUT', 412],
    ]);
    assertCleanLog(store.sink, [store.s3.secretAccessKey, store.s3.accessKeyId]);
  });
});
