import { createContext, runInContext } from '#core/context/index.js';
import { findUpstreamError } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import { createStorage } from '#core/storage/index.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { STORAGE_DRIVER } from '#enums/storage-driver.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink } from '#root/tests/helper/log.js';
import { createUploadSection } from '#root/tests/helper/multipart.js';
import { getServiceAddress, getServiceSkip, reportSkip } from '#root/tests/helper/service.js';
import { isStaleId } from '#root/tests/helper/stale.js';
import { pLimit } from '#utils/async.js';
import { convertStringToMs, nowUtc } from '#utils/date.js';
import { encodeUrlPath } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { mapValues } from '#utils/object.js';
import { signRequest } from '#utils/sigv4.js';
import { decodeXmlEntities } from '#utils/string.js';
import assert from 'node:assert/strict';
import { after } from 'node:test';

export const BUCKET_PREFIX = 'nfs-test-';

// Calls of a helper at once: a bucket of the tests may hold more objects than one process should open sockets for.
const CALLS_AT_ONCE = 32;

// The root account of every MinIO of the tests: the wdt module, CI and docker-compose.yml. No test reads APP_S3_*, so the
// store a developer's .env names is never reached.
const MINIO_ACCOUNT = Object.freeze({ accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' });
const MINIO_REGION = 'us-east-1';
const S3_SERVICE = 's3';

const SKIPPED_TEST_NAME = 'integration tests on MinIO';

const EMPTY_BODY = '';
const FOREIGN_BYTES = Buffer.from('foreign');

const LIST_QUERY = Object.freeze({ 'list-type': '2' });
const CONTINUATION_TOKEN = 'continuation-token';
const XML_ELEMENT = Object.freeze({ NAME: 'Name', KEY: 'Key', NEXT_TOKEN: 'NextContinuationToken' });

const REMOVED_STATUSES = Object.freeze([HTTP_STATUS.NO_CONTENT]);

function toEndpoint() {
  const { host, port } = getServiceAddress('minio');

  return `http://${host}:${port}`;
}

// A name with "/" keeps its segments, as S3 takes it.
function toPath(bucket, name = null) {
  return name === null
    ? `/${bucket}`
    : `/${bucket}/${encodeUrlPath(name)}`;
}

export function readElements(xml, name) {
  return Array.from(xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g')), ([, value]) => decodeXmlEntities(value));
}

// Signed as the adapter signs, sent by fetch() alone: no context, no log, any status resolves. Not through the adapter:
// a broken one must not break the setup of its own tests.
export async function sendToMinio({
  method,
  path,
  query,
  headers,
  body,
  credentials = MINIO_ACCOUNT,
}) {
  const signed = signRequest({
    method,
    url: `${toEndpoint()}${path}`,
    query,
    headers,
    payloadHash: sha256(body ?? EMPTY_BODY),
    credentials,
    region: MINIO_REGION,
    service: S3_SERVICE,
    date: nowUtc(),
  });
  const response = await fetch(signed.url, { method, headers: signed.headers, body });
  const bytes = Buffer.from(await response.arrayBuffer());

  return {
    status: response.status,
    headers: response.headers,
    bytes,
    text: bytes.toString(),
  };
}

async function callMinio(request, what, statuses = [HTTP_STATUS.OK]) {
  const answer = await sendToMinio(request);

  if (!statuses.includes(answer.status)) {
    throw new Error(`MinIO answered ${answer.status} to ${what}: ${answer.text}`);
  }

  return answer;
}

export async function listBucketNames() {
  const { text } = await callMinio({ method: HTTP_METHOD.GET, path: '/' }, 'a list of the buckets');

  return readElements(text, XML_ELEMENT.NAME);
}

async function readObjectNames(bucket, token, names) {
  const query = token === null
    ? LIST_QUERY
    : { ...LIST_QUERY, [CONTINUATION_TOKEN]: token };
  const { text } = await callMinio({ method: HTTP_METHOD.GET, path: toPath(bucket), query }, `a list of ${bucket}`);
  const listed = [...names, ...readElements(text, XML_ELEMENT.KEY)];
  const [nextToken] = readElements(text, XML_ELEMENT.NEXT_TOKEN);

  return nextToken === undefined
    ? listed
    : readObjectNames(bucket, nextToken, listed);
}

// Every name the bucket holds, in the order S3 lists them: by their bytes.
export function listObjectNames(bucket) {
  return readObjectNames(bucket, null, []);
}

// An object of any name, the adapter bypassed: a name outside the key form among them.
export function placeObject(bucket, name, body = FOREIGN_BYTES, headers = {}) {
  return callMinio({
    method: HTTP_METHOD.PUT,
    path: toPath(bucket, name),
    headers,
    body,
  }, `a put of ${name} into ${bucket}`);
}

function mapAtOnce(items, fn) {
  const limit = pLimit(CALLS_AT_ONCE);

  return Promise.all(items.map((item) => limit(() => fn(item))));
}

export function placeObjects(bucket, names) {
  return mapAtOnce(names, (name) => placeObject(bucket, name));
}

export function readObject(bucket, name, method = HTTP_METHOD.GET) {
  return sendToMinio({ method, path: toPath(bucket, name) });
}

export function createBucketName() {
  return `${BUCKET_PREFIX}${uuidv7()}`;
}

export async function addBucket(bucket) {
  await callMinio({ method: HTTP_METHOD.PUT, path: toPath(bucket) }, `the creation of ${bucket}`);

  return bucket;
}

// Emptied first: S3 removes no bucket that holds an object.
export async function removeBucket(bucket) {
  const names = await listObjectNames(bucket);

  await mapAtOnce(names, (name) => callMinio({ method: HTTP_METHOD.DELETE, path: toPath(bucket, name) }, `a delete of ${name} from ${bucket}`, REMOVED_STATUSES));
  await callMinio({ method: HTTP_METHOD.DELETE, path: toPath(bucket) }, `the removal of ${bucket}`, REMOVED_STATUSES);

  return bucket;
}

// The moment is the UUIDv7 the name carries: a bucket of another name is not of the tests' making and is left alone.
function isStaleBucket(name) {
  return name.startsWith(BUCKET_PREFIX) && isStaleId(name.slice(BUCKET_PREFIX.length));
}

// Resolves with the names it has removed: a bucket the file beside this one removes at the same moment must not fail it.
export async function removeStaleBuckets() {
  const stale = (await listBucketNames()).filter((name) => isStaleBucket(name));
  const results = await Promise.allSettled(stale.map((name) => removeBucket(name)));

  return stale.filter((name, index) => results[index].status === 'fulfilled');
}

// The settings the app takes from APP_S3_* for this bucket of the MinIO of the tests; a test of a failure changes one.
export function toMinioSettings(bucket, overrides = {}) {
  return Object.freeze({
    endpoint: toEndpoint(),
    region: MINIO_REGION,
    bucket,
    ...MINIO_ACCOUNT,
    ...overrides,
  });
}

// The upload section of a config of the tests, its storage on S3: the root of its own stays, and no file lands there.
export function toS3UploadSection(s3, storage = {}) {
  return {
    storage: {
      ...createUploadSection().storage,
      driver: STORAGE_DRIVER.S3,
      s3,
      ...storage,
    },
  };
}

// Nearer the deadline of the section than that of config.http, which fetchUpstream takes when a call names none.
export function assertCutBySection(error, { sectionTimeout, httpTimeout }) {
  const { durationMs } = findUpstreamError(error.cause);
  const [sectionMs, httpMs] = [sectionTimeout, httpTimeout].map((timeout) => convertStringToMs(timeout));

  assert.ok(durationMs - sectionMs < httpMs - durationMs, `cut after ${durationMs} ms`);
}

// Each method runs in a context of the test, as in a request or a job: the adapter takes its config and its log there.
function bindToContext(storage, context) {
  return Object.freeze(mapValues(storage, (method) => (...args) => runInContext(context, () => method(...args))));
}

export function openS3Storage(s3, { storage = {} } = {}) {
  const sink = createLogSink();
  const config = createTestConfig({ upload: toS3UploadSection(s3, storage), logger: { level: 'info', stream: sink.stream } });
  const context = createContext({ config, log: createLogger(config.logger) });

  return {
    storage: bindToContext(createStorage(config.upload.storage, { baseUrl: config.app.url }), context),
    sink,
    config,
  };
}

// Another empty bucket, for a test that lists what its bucket holds: it goes with the test, or with the file if that
// fails.
async function createBucket(scope, t) {
  const bucket = await addBucket(createBucketName());

  scope.buckets.add(bucket);
  t.after(async () => {
    await removeBucket(bucket);
    scope.buckets.delete(bucket);
  });

  return bucket;
}

async function openStore(scope, t, { storage } = {}) {
  const bucket = await createBucket(scope, t);
  const s3 = toMinioSettings(bucket);

  return {
    bucket,
    s3,
    ...openS3Storage(s3, { storage }),
    placeObject: (name, body, headers) => placeObject(bucket, name, body, headers),
    placeObjects: (names) => placeObjects(bucket, names),
    listNames: () => listObjectNames(bucket),
  };
}

function removeBuckets(scope) {
  return Promise.all([...scope.buckets].map((bucket) => removeBucket(bucket)));
}

// A bucket of its own for the test file that calls this at its top level, as createTestDb() gives a database: emptied and
// removed after its last test. Without MinIO it returns only "skip", the reason for describe(name, { skip }); in CI it
// throws instead.
export async function createTestBucket() {
  const skip = await getServiceSkip(['minio']);

  if (skip) {
    return { skip: reportSkip(SKIPPED_TEST_NAME, skip) };
  }

  await removeStaleBuckets();

  const bucket = await addBucket(createBucketName());
  const scope = { buckets: new Set([bucket]) };

  after(() => removeBuckets(scope));

  return {
    skip: false,
    bucket,
    s3: toMinioSettings(bucket),
    createBucket: createBucket.bind(null, scope),
    openStore: openStore.bind(null, scope),
  };
}
