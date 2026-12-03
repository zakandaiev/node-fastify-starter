import { createContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { findUpstreamError } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import { toStorageKey } from '#core/storage/key.js';
import { createS3Storage } from '#core/storage/s3.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink } from '#root/tests/helper/log.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { assertCutBySection } from '#root/tests/helper/s3.js';
import { sha256 } from '#utils/hash.js';
import { presignUrl } from '#utils/sigv4.js';
import { escapeHtml } from '#utils/string.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { describe, test } from 'node:test';

const LOOPBACK = '127.0.0.1';

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const S3 = Object.freeze({
  endpoint: 'https://s3.eu-central-1.amazonaws.com',
  region: 'eu-central-1',
  bucket: 'nfs-unit-bucket',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: SECRET,
});
const SECTION = Object.freeze({
  s3: S3,
  maxAge: '365d',
  urlTtl: '7d',
  timeout: '30s',
});

const FACTORY = 'createS3Storage({ s3, maxAge, urlTtl, timeout })';
const METHODS = Object.freeze(['put', 'get', 'delete', 'exists', 'list', 'url']);
const UUID = '019a0000-0000-7000-8000-000000000000';

const EMPTY_PAYLOAD_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const CACHE_FOR_GOOD = 'public, max-age=31536000, immutable';
const AMZ_DATE_REGEXP = /^\d{8}T\d{6}Z$/;
const SIGNATURE_REGEXP = /^[\da-f]{64}$/;
const PRESIGN_PARAMS = Object.freeze(['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Signature']);

// 2026-12-03T00:00:00Z starts a window of half of 7d, 3.5 days from the epoch on, and 10:00 one of half of 1h.
const DAY_START_MS = Date.UTC(2026, 11, 3);
const HOUR_MS = 60 * 60 * 1000;
const TEN_O_CLOCK_MS = DAY_START_MS + 10 * HOUR_MS;
const HALF_HOUR_MS = HOUR_MS / 2;
const HALF_WEEK_MS = 3.5 * 24 * HOUR_MS;

const BYTES = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 bytes', 'latin1');
const NOT_UTF8_BYTES = Buffer.from([0x00, 0xFF, 0xFE, 0x80, 0xC3, 0x28, 0xED, 0xA0, 0x80, 0x0A]);

const LIST_REFUSAL = 'storage.list({ after, limit, signal }) requires limit to be a positive integer, and after null or a key made by toStorageKey(extension)';
const SIGNAL_REFUSAL = 'storage.list({ after, limit, signal }) requires signal to be an AbortSignal';

const BAD_KEYS = Object.freeze([
  '../x.png',
  `../${UUID}.png`,
  `a/${UUID}.png`,
  `${UUID.toUpperCase()}.png`,
  `${UUID}.exe`,
  `${UUID}.PNG`,
  UUID,
  '',
  null,
  undefined,
  1,
  {},
  [`${UUID}.png`],
  Buffer.from(`${UUID}.png`),
]);

// Keys of the store, and names S3 may hold beside them, in the order S3 lists them: by their bytes.
const KEYS = Object.freeze(Array.from({ length: 6 }, (unused, index) => `019a0000-0000-7000-8000-00000000000${index}.${index % 2 ? 'png' : 'webp'}`));
const UPPER_TWIN = `${UUID.toUpperCase()}.png`;
const FOREIGN_EXE = '019a0000-0000-7000-8000-000000000002.exe';
const OBJECTS = Object.freeze([UPPER_TWIN, KEYS[0], KEYS[1], FOREIGN_EXE, ...KEYS.slice(2), 'a&b.txt', `folder/${KEYS[0]}`, 'notes.txt']);
const TOKEN_PREFIX = 'page&';

const LIST_PAGE_MAX_KEYS = 1000;
const KEY_MAX_BYTES = 1024;
// A full page of the longest keys, a byte of each escaped in XML as six, and a kilobyte for the rest of each entry.
const LIST_PAGE_MAX_BYTES = LIST_PAGE_MAX_KEYS * (KEY_MAX_BYTES * 6 + 1024);
const LIST_END = '</ListBucketResult>';
const LINE_FEED = String.fromCharCode(10);
const SHORT_TIMEOUT = '0.2s';
const MAX_FILE_SIZE = '1KB';
const MAX_FILE_BYTES = 1024;

function openStorage(section = {}) {
  return createS3Storage({ ...SECTION, ...section });
}

function readParams(address) {
  return Object.fromEntries(new URL(address).searchParams);
}

function toAmzDate(ms) {
  return new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '');
}

function writeAnswer(response, status, body = '', headers = {}) {
  response.writeHead(status, headers);
  response.end(body);
}

function answerWith(status, body = '') {
  return function answer(request, response) {
    writeAnswer(response, status, body);
  };
}

function errorXml(code, key = KEYS[0]) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>It failed.</Message><Key>${key}</Key><BucketName>${S3.bucket}</BucketName><RequestId>18EDD60BBE38367C</RequestId></Error>`;
}

function listXml(names, { nextToken = null, isTruncated = nextToken !== null } = {}) {
  const token = nextToken === null
    ? ''
    : `<NextContinuationToken>${escapeHtml(nextToken)}</NextContinuationToken>`;
  const contents = names.map((name) => `<Contents><Key>${escapeHtml(name)}</Key><ETag>&#34;0123&#34;</ETag><Size>1</Size></Contents>`).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${S3.bucket}</Name><KeyCount>${names.length}</KeyCount><IsTruncated>${isTruncated}</IsTruncated>${token}${contents}</ListBucketResult>`;
}

// A bucket of these names that pages as ListObjectsV2 does: StartAfter first, then a token of its own, XML-escaped. A page
// holds pageSize names at most, as S3 may give fewer than max-keys asks for.
function answerListing(names, { pageSize = LIST_PAGE_MAX_KEYS } = {}) {
  const sorted = names.toSorted();

  return function answer(request, response) {
    const { 'max-keys': maxKeys, 'start-after': startAfter, 'continuation-token': token } = request.query;
    const start = token === undefined
      ? sorted.filter((name) => startAfter !== undefined && name <= startAfter).length
      : Number(token.slice(TOKEN_PREFIX.length));
    const page = sorted.slice(start, start + Math.min(Number(maxKeys), pageSize));
    const next = start + page.length;

    writeAnswer(response, 200, listXml(page, { nextToken: next < sorted.length ? `${TOKEN_PREFIX}${next}` : null }));
  };
}

async function openFakeS3(t, answer, { section = {}, upload = {} } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const target = new URL(request.url, `http://${LOOPBACK}`);
      const recorded = {
        method: request.method,
        path: target.pathname,
        query: Object.fromEntries(target.searchParams),
        headers: request.headers,
        body: Buffer.concat(chunks),
      };

      requests.push(recorded);
      answer(recorded, response);
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });

  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  const sink = createLogSink();
  const config = createTestConfig({ upload, logger: { level: 'info', stream: sink.stream } });
  const context = createContext({ config, log: createLogger(config.logger) });
  const endpoint = `http://${LOOPBACK}:${server.address().port}`;

  return {
    storage: createS3Storage({ ...SECTION, ...section, s3: { ...S3, endpoint } }),
    requests,
    sink,
    run: (fn) => runInContext(context, fn),
  };
}

// A plain Error that names the work and the reason only: a route answers 500, and an alert repeats for every key.
function assertStorageFailure(error, message) {
  assert.equal(error.constructor, Error);
  assert.equal(error.message, message);
  assert.equal(Object.hasOwn(error, 'statusCode'), false);
  KEYS.forEach((key) => assert.equal(error.message.includes(key), false));
  assert.equal(error.message.includes(S3.bucket), false);

  return true;
}

function assertAnswerCause(error, { reason, method, status }) {
  assert.ok(error.cause instanceof AppError);
  assert.equal(error.cause.code, ERROR_CODE.UPSTREAM_ERROR);
  assert.deepEqual(Object.fromEntries(['reason', 'service', 'method', 'status', 'url'].map((name) => [name, findUpstreamError(error.cause)[name]])), {
    reason,
    service: 's3',
    method,
    status,
    url: undefined,
  });

  return true;
}

describe('createS3Storage', () => {
  test('gives a frozen adapter of put, get, delete, exists, list and url, and calls nothing to make it', (t) => {
    const fetching = t.mock.method(globalThis, 'fetch');
    const storage = createS3Storage({
      ...SECTION,
      driver: 's3',
      root: '/srv/upload',
      publicPath: '/upload/',
      baseUrl: 'https://app.test',
    });

    assert.ok(Object.isFrozen(storage));
    assert.deepEqual(Object.keys(storage), METHODS);
    assert.equal(JSON.stringify(storage).includes(SECRET), false);
    assert.equal(fetching.mock.callCount(), 0);
  });

  test('takes the settings of AWS, of Cloudflare R2 and of MinIO', () => {
    [
      S3,
      { ...S3, endpoint: 'https://0123456789abcdef.r2.cloudflarestorage.com', region: 'auto' },
      {
        ...S3,
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadmin',
      },
    ].forEach((s3) => assert.doesNotThrow(() => openStorage({ s3 })));
  });

  test('requires the settings of S3', () => {
    [undefined, null, 's3', [S3]].forEach((s3) => {
      assert.throws(() => openStorage({ s3 }), {
        name: 'TypeError',
        message: `${FACTORY} requires s3, the settings { endpoint, region, bucket, accessKeyId, secretAccessKey } of config.upload.storage`,
      });
    });

    assert.throws(() => createS3Storage(), /requires s3, the settings/);
  });

  test('refuses each setting its check in env refuses, naming the check rather than retelling its rule, and never quotes the value it refuses', () => {
    const refused = [
      ['endpoint', 'to pass isS3Endpoint(), the check of APP_S3_ENDPOINT', [
        undefined,
        '',
        's3.amazonaws.com',
        'ftp://s3.test',
        'https://s3.test/',
        'https://user:pass@s3.test',
        'https://s3.test?x=1',
        'https://s3.test#x',
        'https://s3.test?',
        'https://s3.test#',
        'https://s3.test/?',
        'https://s3.test/ ',
        'https://s3.test ',
        `https://s3.test/${LINE_FEED}`,
        'https://s3.test/s3%2Fb',
        'https://s3.test/%E0',
        1,
      ]],
      ['region', 'to pass isS3Region(), the check of APP_S3_REGION', [undefined, '', 'EU-CENTRAL-1', 'eu central 1', '-eu', 'eu-', 'eu/1', 1]],
      ['bucket', 'to pass isS3Bucket(), the check of APP_S3_BUCKET', [undefined, 'ab', 'Bucket', 'a..b', '192.168.0.1', '-bucket', 'bucket-', 'a_b', 'a'.repeat(64)]],
      ['accessKeyId', 'to pass isCredentialScopePart(), the check of APP_S3_ACCESS_KEY_ID', [undefined, '', 'AKIA/EXAMPLE', 'AKIA EXAMPLE', 1]],
      ['secretAccessKey', 'to be a non-empty string', [undefined, '', 1, ['secret-value']]],
    ];

    refused.forEach(([name, requirement, values]) => values.forEach((value) => {
      assert.throws(() => openStorage({ s3: { ...S3, [name]: value } }), (error) => {
        assert.equal(error.name, 'TypeError');
        assert.equal(error.message, `${FACTORY} requires s3.${name} ${requirement}`);
        assert.equal(error.message.includes(SECRET), false);
        assert.equal(error.message.includes('secret-value'), false);

        return true;
      }, `${name}: ${JSON.stringify(value)}`);
    }));
  });

  test('requires maxAge, urlTtl and timeout to be durations above zero', () => {
    ['maxAge', 'urlTtl', 'timeout'].forEach((name) => {
      [undefined, null, '', '0s', '-1s', 'soon', '5', 5].forEach((value) => {
        assert.throws(() => openStorage({ [name]: value }), {
          name: 'TypeError',
          message: `${FACTORY} requires maxAge, urlTtl, timeout to be durations above zero, such as "30s"`,
        }, `${name}: ${JSON.stringify(value)}`);
      });
    });
  });

  test('requires urlTtl in whole seconds, its half a second at least and the whole 7 days at most, as SigV4 signs', () => {
    ['2s', '3s', '1h', '7d', '604800s', '1w'].forEach((urlTtl) => assert.doesNotThrow(() => openStorage({ urlTtl }), urlTtl));

    ['1s', '1.5s', '2.5s', '7.5d', '604801s', '8d', '2w'].forEach((urlTtl) => {
      assert.throws(() => openStorage({ urlTtl }), {
        name: 'TypeError',
        message: `${FACTORY} requires urlTtl in whole seconds from 2s to 604800s, the longest life SigV4 signs an address for`,
      }, urlTtl);
    });
  });
});

describe('url', () => {
  test('signs a GET of the object at its path-style address for urlTtl, by the host alone, without a call', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: TEN_O_CLOCK_MS });

    const fetching = t.mock.method(globalThis, 'fetch');
    const storage = openStorage();
    const key = toStorageKey('webp');
    const address = storage.url(key);
    const target = new URL(address);
    const params = readParams(address);

    assert.equal(`${target.origin}${target.pathname}`, `${S3.endpoint}/${S3.bucket}/${key}`);
    assert.deepEqual([...target.searchParams.keys()], PRESIGN_PARAMS);
    assert.deepEqual({ ...params, 'X-Amz-Signature': undefined }, {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${S3.accessKeyId}/20261203/eu-central-1/s3/aws4_request`,
      'X-Amz-Date': '20261203T000000Z',
      'X-Amz-Expires': '604800',
      'X-Amz-SignedHeaders': 'host',
      'X-Amz-Signature': undefined,
    });
    assert.match(params['X-Amz-Signature'], SIGNATURE_REGEXP);
    assert.equal(address.includes(SECRET), false);
    assert.equal(fetching.mock.callCount(), 0);
  });

  test('is the presigned address of the start of its window, which every adapter of the section gives alike', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: TEN_O_CLOCK_MS + 1234 });

    const key = toStorageKey('pdf');
    const address = openStorage().url(key);

    assert.equal(address, presignUrl({
      method: 'GET',
      url: `${S3.endpoint}/${S3.bucket}/${key}`,
      credentials: { accessKeyId: S3.accessKeyId, secretAccessKey: SECRET },
      region: S3.region,
      service: 's3',
      date: new Date(DAY_START_MS),
      expiresIn: 604800,
    }));
    assert.equal(openStorage().url(key), address);
  });

  test('stays the same through a window of half of urlTtl and changes in the next, still valid for half of urlTtl at the end of its own', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: TEN_O_CLOCK_MS });

    const storage = openStorage({ urlTtl: '1h' });
    const key = toStorageKey('png');
    const first = storage.url(key);

    t.mock.timers.tick(HALF_HOUR_MS - 1);

    const late = storage.url(key);

    t.mock.timers.tick(1);

    const next = storage.url(key);
    const endMs = TEN_O_CLOCK_MS + Number(readParams(late)['X-Amz-Expires']) * 1000;

    assert.equal(late, first);
    assert.notEqual(next, first);
    assert.deepEqual([first, next].map((address) => readParams(address)['X-Amz-Date']), ['20261203T100000Z', '20261203T103000Z']);
    assert.equal(readParams(next)['X-Amz-Expires'], '3600');
    assert.ok(endMs - (TEN_O_CLOCK_MS + HALF_HOUR_MS - 1) >= HALF_HOUR_MS);
  });

  test('takes its windows from the epoch, so 7d gives two a week, at midnight and at noon', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: DAY_START_MS + HALF_WEEK_MS - 1 });

    const storage = openStorage();
    const key = toStorageKey('jpg');
    const before = readParams(storage.url(key))['X-Amz-Date'];

    t.mock.timers.tick(1);

    assert.deepEqual([before, readParams(storage.url(key))['X-Amz-Date']], [toAmzDate(DAY_START_MS), toAmzDate(DAY_START_MS + HALF_WEEK_MS)]);
    assert.equal(toAmzDate(DAY_START_MS + HALF_WEEK_MS), '20261206T120000Z');
  });

  test('signs an odd urlTtl for a window of its half rounded down: an address lives longer than half of it', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: TEN_O_CLOCK_MS + 999 });

    const storage = openStorage({ urlTtl: '3s' });
    const key = toStorageKey('png');
    const first = readParams(storage.url(key));

    t.mock.timers.tick(1);

    const second = readParams(storage.url(key));

    assert.deepEqual([first['X-Amz-Date'], second['X-Amz-Date'], second['X-Amz-Expires']], ['20261203T100000Z', '20261203T100001Z', '3']);
  });
});

describe('the key', () => {
  test('is refused by every method unless toStorageKey made it, before any call', async (t) => {
    const fetching = t.mock.method(globalThis, 'fetch');
    const storage = openStorage();
    const methods = [
      [(key) => storage.put(key, BYTES), 'storage.put(key, bytes)'],
      [(key) => storage.get(key), 'storage.get(key)'],
      [(key) => storage.delete(key), 'storage.delete(key)'],
      [(key) => storage.exists(key), 'storage.exists(key)'],
    ];

    await Promise.all(BAD_KEYS.flatMap((key) => methods.map(([call, signature]) => assert.rejects(call(key), {
      name: 'TypeError',
      message: `${signature} requires a key made by toStorageKey(extension)`,
    }))));

    BAD_KEYS.forEach((key) => {
      assert.throws(() => storage.url(key), {
        name: 'TypeError',
        message: 'storage.url(key) requires a key made by toStorageKey(extension)',
      });
    });

    assert.equal(fetching.mock.callCount(), 0);
  });

  test('put refuses bytes that are not a Buffer or a Uint8Array, and list a limit or an after it cannot page by and a signal that is not an AbortSignal, before any call', async (t) => {
    const fetching = t.mock.method(globalThis, 'fetch');
    const storage = openStorage();
    const limits = [undefined, null, 0, -1, 1.5, '3', Number.NaN, Infinity];
    const cursors = ['', 'x', UUID, `${UUID}.exe`, `${UUID.toUpperCase()}.png`, 1, {}, [toStorageKey('png')]];

    await Promise.all([
      ...['text', null, 1, new Uint16Array(2), new ArrayBuffer(2)].map((bytes) => assert.rejects(storage.put(toStorageKey('png'), bytes), {
        name: 'TypeError',
        message: 'storage.put(key, bytes) requires the bytes of the file as a Buffer or a Uint8Array',
      })),
      ...limits.map((limit) => assert.rejects(storage.list({ limit }), { name: 'TypeError', message: LIST_REFUSAL })),
      ...cursors.map((after) => assert.rejects(storage.list({ after, limit: 1 }), { name: 'TypeError', message: LIST_REFUSAL })),
      assert.rejects(storage.list(), { name: 'TypeError', message: LIST_REFUSAL }),
      assert.rejects(storage.list({ limit: 1, signal: {} }), { name: 'TypeError', message: SIGNAL_REFUSAL }),
    ]);
    assert.equal(fetching.mock.callCount(), 0);
  });
});

describe('put', () => {
  test('sends the object with its type, its cache policy, its disposition and If-None-Match, signed over the SHA-256 of its body', async (t) => {
    const fake = await openFakeS3(t, answerWith(200));
    const webpKey = toStorageKey('webp');
    const pdfKey = toStorageKey('pdf');

    assert.equal(await fake.run(() => fake.storage.put(webpKey, BYTES)), undefined);
    await fake.run(() => fake.storage.put(pdfKey, NOT_UTF8_BYTES));

    const [webp, pdf] = fake.requests;

    assert.deepEqual([webp.method, webp.path, webp.query], ['PUT', `/${S3.bucket}/${webpKey}`, {}]);
    assert.deepEqual(webp.body, BYTES);
    assert.deepEqual(pdf.body, NOT_UTF8_BYTES);
    assert.deepEqual([webp, pdf].map(({ headers }) => [headers['content-type'], headers['cache-control'], headers['content-disposition'], headers['if-none-match']]), [
      ['image/webp', CACHE_FOR_GOOD, 'inline', '*'],
      ['application/pdf', CACHE_FOR_GOOD, 'attachment', '*'],
    ]);
    assert.deepEqual([webp, pdf].map(({ headers }) => headers['x-amz-content-sha256']), [sha256(BYTES), sha256(NOT_UTF8_BYTES)]);
    assert.match(webp.headers['x-amz-date'], AMZ_DATE_REGEXP);
    assert.match(webp.headers.authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=${S3.accessKeyId}/\\d{8}/eu-central-1/s3/aws4_request, SignedHeaders=cache-control;content-disposition;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=[\\da-f]{64}$`));
  });

  test('writes the cache policy of maxAge in whole seconds, rounded down', async (t) => {
    const fake = await openFakeS3(t, answerWith(200), { section: { maxAge: '90.9s' } });

    await fake.run(() => fake.storage.put(toStorageKey('png'), BYTES));

    assert.equal(fake.requests[0].headers['cache-control'], 'public, max-age=90, immutable');
  });

  test('fails on a key that holds an object with the code S3 gives, and with no key, bucket or body in the message', async (t) => {
    const fake = await openFakeS3(t, answerWith(412, errorXml('PreconditionFailed')));

    await assert.rejects(fake.run(() => fake.storage.put(KEYS[0], BYTES)), (error) => assertStorageFailure(error, 'Storage failed to write a file: PreconditionFailed')
      && assertAnswerCause(error, { reason: 'status', method: 'PUT', status: 412 }));
  });
});

describe('get, delete and exists', () => {
  test('get gives the bytes as stored, any byte included, and null for a key S3 does not hold, with a code or without', async (t) => {
    const answers = {
      [KEYS[0]]: [200, NOT_UTF8_BYTES],
      [KEYS[1]]: [404, errorXml('NoSuchKey', KEYS[1])],
      [KEYS[2]]: [404, ''],
    };
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, ...answers[request.path.split('/').at(-1)]));
    const read = await fake.run(() => Promise.all(KEYS.slice(0, 3).map((key) => fake.storage.get(key))));

    assert.ok(Buffer.isBuffer(read[0]));
    assert.deepEqual(read, [NOT_UTF8_BYTES, null, null]);
    assert.deepEqual(fake.requests.map(({ method, headers }) => [method, headers['x-amz-content-sha256']]), Array(3).fill(['GET', EMPTY_PAYLOAD_HASH]));
  });

  test('get reads no more than the largest file the app stores', async (t) => {
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, 200, request.path.endsWith(KEYS[0])
      ? Buffer.alloc(MAX_FILE_BYTES)
      : Buffer.alloc(MAX_FILE_BYTES + 1)), { upload: { maxFileSize: MAX_FILE_SIZE } });

    assert.equal((await fake.run(() => fake.storage.get(KEYS[0]))).length, MAX_FILE_BYTES);
    await assert.rejects(fake.run(() => fake.storage.get(KEYS[1])), (error) => assertStorageFailure(error, 'Storage failed to read a file: too-large'));
  });

  test('delete is true for 204 and 200, which S3 gives whether the key held an object or not, and false for a 404 of the key', async (t) => {
    const answers = {
      [KEYS[0]]: [204],
      [KEYS[1]]: [200],
      [KEYS[2]]: [404, errorXml('NoSuchKey', KEYS[2])],
    };
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, ...answers[request.path.split('/').at(-1)]));

    assert.deepEqual(await fake.run(() => Promise.all(KEYS.slice(0, 3).map((key) => fake.storage.delete(key)))), [true, true, false]);
    assert.deepEqual(fake.requests.map(({ method }) => method), ['DELETE', 'DELETE', 'DELETE']);
  });

  test('exists asks with HEAD: true for 200, false for 404', async (t) => {
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, request.path.endsWith(KEYS[0]) ? 200 : 404));

    assert.deepEqual(await fake.run(() => Promise.all([fake.storage.exists(KEYS[0]), fake.storage.exists(KEYS[1])])), [true, false]);
    assert.deepEqual(fake.requests.map(({ method }) => method), ['HEAD', 'HEAD']);
  });

  test('a 404 of a missing bucket fails, as it is not a missing key; only HEAD, which has no body to tell it by, finds nothing', async (t) => {
    const fake = await openFakeS3(t, answerWith(404, errorXml('NoSuchBucket')));

    await fake.run(async () => {
      await assert.rejects(fake.storage.get(KEYS[0]), (error) => assertStorageFailure(error, 'Storage failed to read a file: NoSuchBucket'));
      await assert.rejects(fake.storage.delete(KEYS[0]), (error) => assertStorageFailure(error, 'Storage failed to delete a file: NoSuchBucket'));
      await assert.rejects(fake.storage.put(KEYS[0], BYTES), (error) => assertStorageFailure(error, 'Storage failed to write a file: NoSuchBucket'));
      await assert.rejects(fake.storage.list({ limit: 1 }), (error) => assertStorageFailure(error, 'Storage failed to list the files: NoSuchBucket'));
      assert.equal(await fake.storage.exists(KEYS[0]), false);
    });
  });

  test('a failure without a code of S3 is told by its status: a page of a proxy, a code that is no word, a HEAD', async (t) => {
    const answers = {
      [KEYS[0]]: [500, '<html><body>Bad gateway of the proxy</body></html>'],
      [KEYS[1]]: [503, errorXml(`Slow down ${KEYS[1]}`)],
      [KEYS[2]]: [400, errorXml('A'.repeat(65))],
      [KEYS[3]]: [403, errorXml('AccessDenied')],
    };
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, ...answers[request.path.split('/').at(-1)]));

    await fake.run(async () => {
      await assert.rejects(fake.storage.get(KEYS[0]), (error) => assertStorageFailure(error, 'Storage failed to read a file: HTTP 500')
        && assertAnswerCause(error, { reason: 'status', method: 'GET', status: 500 }));
      await assert.rejects(fake.storage.get(KEYS[1]), (error) => assertStorageFailure(error, 'Storage failed to read a file: HTTP 503'));
      await assert.rejects(fake.storage.delete(KEYS[2]), (error) => assertStorageFailure(error, 'Storage failed to delete a file: HTTP 400'));
      await assert.rejects(fake.storage.get(KEYS[3]), (error) => assertStorageFailure(error, 'Storage failed to read a file: AccessDenied'));
      await assert.rejects(fake.storage.exists(KEYS[3]), (error) => assertStorageFailure(error, 'Storage failed to check a file: HTTP 403')
        && assertAnswerCause(error, { reason: 'status', method: 'HEAD', status: 403 }));
    });
  });
});

describe('list', () => {
  test('reads the pages of ListObjectsV2 in turn, keeps the keys of the store alone, and asks every page for 1000 keys however few are still missing', async (t) => {
    const fake = await openFakeS3(t, answerListing(OBJECTS, { pageSize: 3 }));
    const keys = await fake.run(() => fake.storage.list({ limit: KEYS.length + 1 }));

    assert.deepEqual(keys, KEYS);
    assert.deepEqual(fake.requests.map(({ method, path }) => `${method} ${path}`), Array(4).fill(`GET /${S3.bucket}`));
    assert.deepEqual(fake.requests.map(({ query }) => query), [
      { 'list-type': '2', 'max-keys': '1000' },
      { 'list-type': '2', 'max-keys': '1000', 'continuation-token': `${TOKEN_PREFIX}3` },
      { 'list-type': '2', 'max-keys': '1000', 'continuation-token': `${TOKEN_PREFIX}6` },
      { 'list-type': '2', 'max-keys': '1000', 'continuation-token': `${TOKEN_PREFIX}9` },
    ]);
  });

  test('starts after "after" on the first page only, and gives nothing past the last key', async (t) => {
    const fake = await openFakeS3(t, answerListing(OBJECTS, { pageSize: 2 }));

    assert.deepEqual(await fake.run(() => fake.storage.list({ after: KEYS[2], limit: 10 })), KEYS.slice(3));
    assert.deepEqual(fake.requests[0].query, { 'list-type': '2', 'max-keys': '1000', 'start-after': KEYS[2] });

    fake.requests.length = 0;

    assert.deepEqual(await fake.run(() => fake.storage.list({ after: KEYS.at(-1), limit: 2 })), []);
    assert.deepEqual(fake.requests.map(({ query }) => query), [
      { 'list-type': '2', 'max-keys': '1000', 'start-after': KEYS.at(-1) },
      { 'list-type': '2', 'max-keys': '1000', 'continuation-token': `${TOKEN_PREFIX}10` },
    ]);
  });

  test('asks for 1000 keys a page at most, the bound of the protocol', async (t) => {
    const fake = await openFakeS3(t, answerListing(OBJECTS));

    assert.deepEqual(await fake.run(() => fake.storage.list({ limit: LIST_PAGE_MAX_KEYS * 5 })), KEYS);
    assert.deepEqual(fake.requests.map(({ query }) => query['max-keys']), [String(LIST_PAGE_MAX_KEYS)]);
  });

  test('reads a page as large as the largest page of the protocol, far past the ceiling of config.http, and fails on one a byte larger', async (t) => {
    const longNames = Array.from({ length: LIST_PAGE_MAX_KEYS - 1 }, (unused, index) => `${String(index).padStart(3, '0')}${'"'.repeat(KEY_MAX_BYTES - 3)}`);
    const page = listXml([KEYS[0], ...longNames]);
    const largestPage = page.replace(LIST_END, `${' '.repeat(LIST_PAGE_MAX_BYTES - Buffer.byteLength(page))}${LIST_END}`);
    const answers = [largestPage, Buffer.alloc(LIST_PAGE_MAX_BYTES + 1)];
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, 200, answers[fake.requests.length - 1]));

    await fake.run(async () => {
      assert.deepEqual(await fake.storage.list({ limit: 2 }), [KEYS[0]]);
      await assert.rejects(fake.storage.list({ limit: 2 }), (error) => assertStorageFailure(error, 'Storage failed to list the files: too-large'));
    });
    assert.equal(Buffer.byteLength(largestPage), LIST_PAGE_MAX_BYTES);
    assert.ok(LIST_PAGE_MAX_BYTES > createTestConfig().http.maxResponseBytes);
  });

  test('reads a key written with a reference of XML as the key it names', async (t) => {
    const fake = await openFakeS3(t, answerWith(200, listXml([]).replace('</ListBucketResult>', `<Contents><Key>&#48;${KEYS[0].slice(1)}</Key></Contents><Contents><Key>${KEYS[1].replace('.', '&#x2E;')}</Key></Contents></ListBucketResult>`)));

    assert.deepEqual(await fake.run(() => fake.storage.list({ limit: 5 })), KEYS.slice(0, 2));
  });

  test('fails on an answer it cannot page on: no token after a cut page, the same token again, no listing at all', async (t) => {
    const answers = [
      listXml([KEYS[0]], { isTruncated: true }),
      '<html><body>Not a listing</body></html>',
      listXml(['notes.txt'], { nextToken: 'same' }),
      listXml(['notes.txt'], { nextToken: 'same' }),
      listXml([]),
    ];
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, 200, answers[fake.requests.length - 1]));

    await fake.run(async () => {
      await assert.rejects(fake.storage.list({ limit: 2 }), (error) => assertStorageFailure(error, 'Storage failed to list the files: invalid-answer')
        && assertAnswerCause(error, { reason: 'invalid-answer', method: 'GET', status: 200 }));
      await assert.rejects(fake.storage.list({ limit: 2 }), (error) => assertStorageFailure(error, 'Storage failed to list the files: invalid-answer'));
      await assert.rejects(fake.storage.list({ limit: 2 }), (error) => assertStorageFailure(error, 'Storage failed to list the files: invalid-answer'));
    });
    assert.equal(fake.requests.length, 4);
    assert.deepEqual(fake.requests.at(-1).query['continuation-token'], 'same');
  });

  test('stops between two pages once its signal aborts, with the reason of the signal as it is, and asks nothing under a signal aborted before', async (t) => {
    const controller = new AbortController();
    const listing = answerListing(OBJECTS, { pageSize: 2 });
    const fake = await openFakeS3(t, (request, response) => {
      controller.abort();
      listing(request, response);
    });

    function isReason(error) {
      assert.equal(error, controller.signal.reason);

      return true;
    }

    await fake.run(async () => {
      await assert.rejects(fake.storage.list({ limit: KEYS.length, signal: controller.signal }), isReason);
      await assert.rejects(fake.storage.list({ limit: 1, signal: controller.signal }), isReason);
    });
    assert.equal(fake.requests.length, 1);
  });
});

describe('a failure of the way there', () => {
  test('is named by its reason for every method: a port that is closed', async () => {
    const port = await getFreePort();
    const config = createTestConfig();
    const context = createContext({ config, log: createLogger(config.logger) });
    const storage = openStorage({ s3: { ...S3, endpoint: `http://${LOOPBACK}:${port}` } });
    const calls = [
      [() => storage.put(KEYS[0], BYTES), 'write a file'],
      [() => storage.get(KEYS[0]), 'read a file'],
      [() => storage.delete(KEYS[0]), 'delete a file'],
      [() => storage.exists(KEYS[0]), 'check a file'],
      [() => storage.list({ limit: 1 }), 'list the files'],
    ];

    await runInContext(context, () => Promise.all(calls.map(([call, operation]) => assert.rejects(call(), (error) => {
      assertStorageFailure(error, `Storage failed to ${operation}: network`);
      assert.equal(findUpstreamError(error.cause).reason, 'network');

      return true;
    }))));
  });

  test('is named by its reason: a store that never answers, cut at the timeout of the section rather than the longer one of config.http', async (t) => {
    const fake = await openFakeS3(t, () => {}, { section: { timeout: SHORT_TIMEOUT } });

    await assert.rejects(fake.run(() => fake.storage.get(KEYS[0])), (error) => {
      assertStorageFailure(error, 'Storage failed to read a file: timeout');
      assertCutBySection(error, { sectionTimeout: SHORT_TIMEOUT, httpTimeout: createTestConfig().http.timeout });

      return true;
    });
  });
});

describe('the log', () => {
  test('tells each call by its service, method, status and an address without the values of its query, never a secret or a signature', async (t) => {
    const fake = await openFakeS3(t, (request, response) => writeAnswer(response, 200, request.method === 'GET' ? listXml(KEYS.slice(0, 1), { nextToken: 'next-secret-token' }) : ''));

    await fake.run(() => fake.storage.put(KEYS[0], BYTES));
    await fake.run(() => fake.storage.list({ limit: 1 }));

    const text = JSON.stringify(fake.sink.lines);

    assert.deepEqual(fake.sink.lines.map(({ upstream }) => [upstream.service, upstream.method, upstream.status]), [['s3', 'PUT', 200], ['s3', 'GET', 200]]);
    [SECRET, S3.accessKeyId, 'AWS4-HMAC-SHA256', 'Signature', 'x-amz', `max-keys=${LIST_PAGE_MAX_KEYS}`].forEach((piece) => assert.equal(text.includes(piece), false, piece));
  });
});
