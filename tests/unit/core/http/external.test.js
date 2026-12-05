import { createHttpConfig } from '#config/http.js';
import { createContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { fetchExternal } from '#core/http/external.js';
import { findUpstreamError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { createRawServer, readByteByByte } from '#root/tests/helper/net.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { createCertificate, trustCertificate } from '#root/tests/helper/tls.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ADDRCONFIG } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { platform } from 'node:process';
import { describe, test } from 'node:test';

const LOOPBACK = '127.0.0.1';

// The hints net gives the lookup of a connection: outside Windows ADDRCONFIG drops ::1 where no interface but the
// loopback has IPv6, as in a container.
const CONNECTION_LOOKUP_HINTS = platform === 'win32' ? 0 : ADDRCONFIG;
const LOOPBACK_NETWORK = '127.0.0.1/32';
const SERVICE = 'test-avatar';

const PNG_TYPE = 'image/png';
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]);
const ALLOWED = Object.freeze({ allowedHosts: Object.freeze([LOOPBACK]), allowedTypes: Object.freeze([PNG_TYPE]) });

const REQUEST_MESSAGE = 'Upstream request';
const FAILED_MESSAGE = 'Upstream request failed';

const HTTP_DEFAULTS = createHttpConfig();

const MAX_BYTES = 64;
const STREAM_CHUNK = Buffer.alloc(16);
const STREAM_INTERVAL_MS = 5;

const SHORT_TIMEOUT = '0.3s';
const SHORT_TIMEOUT_MS = 300;
// The millisecond clock of libuv floors the moment a timer starts at: a timer may fire a millisecond early.
const TIMER_SLACK_MS = 5;
// Far below the default deadline of 10s: a refusal that waited for the deadline is not the one under test.
const QUICK_MS = 2000;

const HOP_DELAY_MS = 300;
const HOPS_TIMEOUT = '0.5s';

const USER_NAME = 'anna.kovalenko';

// A push of Web Push: binary bytes, and the headers a push service reads.
const PUSH_SERVICE = 'test-push';
const PUSH_BODY = randomBytes(300);
const PUSH_HEADERS = Object.freeze({
  TTL: '60',
  Urgency: 'high',
  Topic: '0193a2b4c5d67e8f9a0b1c2d3e4f5a6b',
  'Content-Encoding': 'aes128gcm',
  'Content-Type': 'application/octet-stream',
  Authorization: 'vapid t=header.claims.signature, k=BPublicKey',
});
const SENT_HEADERS = Object.freeze({
  ttl: '60',
  urgency: 'high',
  topic: '0193a2b4c5d67e8f9a0b1c2d3e4f5a6b',
  'content-encoding': 'aes128gcm',
  'content-type': 'application/octet-stream',
  authorization: 'vapid t=header.claims.signature, k=BPublicKey',
});
const REDIRECTS = Object.freeze([301, 302, 303, 307, 308]);
const REFUSALS = Object.freeze([400, 401, 403, 404, 410, 413, 429, 500, 503]);

const CRLF = '\r\n';
const UPGRADE_ANSWER = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: other', 'Connection: Upgrade', '', ''].join(CRLF);
const MOVED_ANSWER = ['HTTP/1.1 302 Found', 'Location: /upgrade', 'Content-Length: 0', '', ''].join(CRLF);

// A label over 63 characters: the lookup of such a name fails without a query.
const UNRESOLVABLE_SITE = `${'a'.repeat(64)}.test`;

// The content type of a TLS record that carries a handshake, the first byte a client sends.
const TLS_HANDSHAKE_RECORD = 0x16;

const CERTIFICATE = createCertificate(LOOPBACK);

function openContext({ networks = [LOOPBACK_NETWORK], external = {} } = {}) {
  const sink = createLogSink();
  const config = createTestConfig({
    http: { external: { ...HTTP_DEFAULTS.external, allowedPrivateNetworks: networks, ...external } },
    logger: { level: 'info', stream: sink.stream },
  });
  const context = createContext({ config, log: createLogger(config.logger) });

  function run(fn) {
    return runInContext(context, fn);
  }

  return { sink, run };
}

function fetchFrom(run, url, options = {}) {
  return run(() => fetchExternal(url, { service: SERVICE, ...ALLOWED, ...options }));
}

function postTo(run, url, options = {}) {
  return run(() => fetchExternal(url, {
    service: PUSH_SERVICE,
    method: 'POST',
    allowedHosts: [LOOPBACK],
    headers: PUSH_HEADERS,
    body: PUSH_BODY,
    ...options,
  }));
}

function answerStatus(status, headers = {}) {
  function answer(request, response) {
    response.writeHead(status, headers);
    response.end();
  }

  return answer;
}

// A local upstream: "answer" writes each response as node:http lets it, and every request is recorded once read, its body
// with it. With "secure", the key and the certificate of a TLS server, it is an https one.
async function createUpstream(t, answer, { secure = null } = {}) {
  const requests = [];
  const sockets = new Set();

  function handle(request, response) {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      answer(request, response);
    });
  }

  const server = secure
    ? https.createServer(secure, handle)
    : http.createServer(handle);
  const protocol = secure
    ? 'https'
    : 'http';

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

  const { port } = server.address();

  return { url: `${protocol}://${LOOPBACK}:${port}`, port, requests };
}

function answerPng(request, response) {
  response.writeHead(200, { 'content-type': PNG_TYPE, 'content-length': String(PNG.length) });
  response.end(PNG);
}

function redirect(response, location) {
  response.writeHead(302, { location });
  response.end();
}

// The path /hops/N redirects N times before the image.
function answerHops(request, response) {
  const hopsLeft = Number(request.url.split('/').at(-1));

  if (hopsLeft > 0) {
    redirect(response, `/hops/${hopsLeft - 1}`);
  } else {
    answerPng(request, response);
  }
}

// Writes a chunk at a time and never ends: only a reader that stops reading gets out.
function streamForever(response) {
  const timer = setInterval(() => response.write(STREAM_CHUNK), STREAM_INTERVAL_MS);

  response.once('close', () => clearInterval(timer));
}

function assertUpstreamFailure(error, reason, label = reason) {
  assert.ok(error instanceof AppError, `${label}: ${error}`);
  assert.equal(error.code, 'UPSTREAM_ERROR', label);
  assert.equal(error.statusCode, 502, label);
  assert.ok(error.cause instanceof UpstreamError, `${label}: ${error.cause}`);
  assert.equal(error.cause.reason, reason, label);

  return error.cause;
}

describe('fetchExternal', () => {
  test('resolves with the address, the status, the type and the bytes of an answer from an allowed host and of an allowed type', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);
    const result = await fetchFrom(run, `${upstream.url}/avatars/1.png`);

    assert.deepEqual(Object.keys(result).sort(), ['bytes', 'contentType', 'status', 'url']);
    assert.equal(result.url, `${upstream.url}/avatars/1.png`);
    assert.equal(result.status, 200);
    assert.equal(result.contentType, PNG_TYPE);
    assert.ok(Buffer.isBuffer(result.bytes));
    assert.deepEqual(result.bytes, PNG);
  });

  test('takes the address as a URL object too', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);
    const result = await fetchFrom(run, new URL(`${upstream.url}/avatars/1.png`));

    assert.deepEqual(result.bytes, PNG);
  });

  test('asks with GET for the types it takes, and for the bytes as they are, not compressed', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);

    await fetchFrom(run, `${upstream.url}/avatars/1.png`, { allowedTypes: [PNG_TYPE, 'image/webp'] });

    const [request] = upstream.requests;

    assert.equal(request.method, 'GET');
    assert.equal(request.headers.accept, 'image/png, image/webp');
    assert.equal(request.headers['accept-encoding'], 'identity');
  });

  test('reads a type by its essence: neither its parameters nor the case of its letters count', async (t) => {
    const { run } = openContext();
    const types = ['image/png; charset=binary', 'Image/PNG'];
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200, { 'content-type': types[Number(request.url.slice(1))] });
      response.end(PNG);
    });
    const results = await Promise.all(types.map((type, index) => fetchFrom(run, `${upstream.url}/${index}`)));

    results.forEach((result, index) => assert.equal(result.contentType, PNG_TYPE, types[index]));
  });

  test('reads a body of exactly maxBytes whole', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);
    const result = await fetchFrom(run, `${upstream.url}/avatars/1.png`, { maxBytes: PNG.length });

    assert.deepEqual(result.bytes, PNG);
  });
});

describe('fetchExternal: hosts and addresses', () => {
  test('refuses a loopback address unless config.http.external.allowedPrivateNetworks lets it through', async (t) => {
    const { run } = openContext({ networks: [] });
    const upstream = await createUpstream(t, answerPng);
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assertUpstreamFailure(error, 'refused-address');
    assert.deepEqual(upstream.requests, []);
  });

  test('refuses a redirect to a private address at once, even one its allow-list names', async (t) => {
    const { run } = openContext();
    const targets = [
      'http://10.0.0.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://0.0.0.0/',
    ];
    const allowedHosts = [LOOPBACK, '10.0.0.1', '169.254.169.254', '::ffff:a9fe:a9fe', '0.0.0.0'];
    const upstream = await createUpstream(t, (request, response) => redirect(response, targets[Number(request.url.slice(1))]));
    const { result: errors, durationMs } = await timeIt(() => Promise.all(targets.map((target, index) => rejectionOf(fetchFrom(run, `${upstream.url}/${index}`, { allowedHosts })))));

    errors.forEach((error, index) => assertUpstreamFailure(error, 'refused-address', targets[index]));
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
    assert.equal(upstream.requests.length, targets.length);
  });

  test('checks the lookup of every hop: a redirect to an allowed name that resolves to a private address goes no further', async (t) => {
    const addresses = await dnsLookup('localhost', { all: true, hints: CONNECTION_LOOKUP_HINTS });

    if (addresses.every(({ address }) => address === LOOPBACK)) {
      t.skip('a connection finds localhost at 127.0.0.1 alone here: no address of it lies outside the networks the test allows');

      return false;
    }

    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => (request.url === '/start'
      ? redirect(response, `http://localhost:${upstream.port}/final.png`)
      : answerPng(request, response)));
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/start`, { allowedHosts: [LOOPBACK, 'localhost'] }));

    assertUpstreamFailure(error, 'refused-address');
    assert.deepEqual(upstream.requests.map((request) => request.path), ['/start']);

    return true;
  });

  test('speaks TLS to an https address: the first byte it sends opens a handshake', async (t) => {
    const { run } = openContext();
    const firstBytes = [];
    const server = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        firstBytes.push(chunk[0]);
        socket.destroy();
      });
    });

    t.after(() => server.close());
    server.listen(0, LOOPBACK);
    await once(server, 'listening');

    const error = await rejectionOf(fetchFrom(run, `https://${LOOPBACK}:${server.address().port}/avatars/1.png`));

    assertUpstreamFailure(error, 'network');
    assert.deepEqual(firstBytes, [TLS_HANDSHAKE_RECORD]);
  });

  test('refuses a host whose name resolves to a private address at the lookup, before any request', async (t) => {
    const { run } = openContext({ networks: [] });
    const upstream = await createUpstream(t, answerPng);
    const error = await rejectionOf(fetchFrom(run, `http://localhost:${upstream.port}/avatars/1.png`, { allowedHosts: ['localhost'] }));

    assertUpstreamFailure(error, 'refused-address');
    assert.deepEqual(upstream.requests, []);
  });

  test('refuses a redirect to a host that is not on its allow-list', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => redirect(response, 'http://evil.example.test/avatars/1.png'));
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assertUpstreamFailure(error, 'refused-host');
    assert.equal(upstream.requests.length, 1);
  });

  test('refuses an IPv6 literal of a loopback address, [::1], by its address when the allow-list names it', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);
    const url = `http://[::1]:${upstream.port}/avatars/1.png`;
    const [listed, unlisted] = await Promise.all([
      rejectionOf(fetchFrom(run, url, { allowedHosts: ['::1'] })),
      rejectionOf(fetchFrom(run, url)),
    ]);

    assertUpstreamFailure(listed, 'refused-address');
    assertUpstreamFailure(unlisted, 'refused-host');
  });

  test('refuses with "invalid-url" an address with credentials, another scheme and what is not a URL, before any request', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);
    const addresses = [
      `http://anna:p4ssw0rd@${LOOPBACK}:${upstream.port}/avatars/1.png`,
      `http://anna@${LOOPBACK}:${upstream.port}/avatars/1.png`,
      `ftp://${LOOPBACK}:${upstream.port}/avatars/1.png`,
      'file:///C:/avatars/1.png',
      `${LOOPBACK}:${upstream.port}/avatars/1.png`,
      undefined,
    ];
    const errors = await Promise.all(addresses.map((url) => rejectionOf(fetchFrom(run, url))));

    errors.forEach((error, index) => assertUpstreamFailure(error, 'invalid-url', String(addresses[index])));
    assert.deepEqual(upstream.requests, []);
  });

  test('refuses with "invalid-url" a redirect to an address with credentials or of another scheme', async (t) => {
    const { run } = openContext();
    const targets = [`ftp://${LOOPBACK}/avatars/1.png`, `http://anna:p4ssw0rd@${LOOPBACK}/avatars/1.png`];
    const upstream = await createUpstream(t, (request, response) => redirect(response, targets[Number(request.url.slice(1))]));
    const errors = await Promise.all(targets.map((target, index) => rejectionOf(fetchFrom(run, `${upstream.url}/${index}`))));

    errors.forEach((error, index) => assertUpstreamFailure(error, 'invalid-url', targets[index]));
    assert.equal(upstream.requests.length, targets.length);
  });

  // A name that passes the allow-list is looked up, and no name under .test resolves (RFC 2606): a refused
  // host shows it was refused before the lookup, any other failure that the lookup was tried.
  test('matches a host and its subdomains, never a host that merely ends with the same letters', async () => {
    const { run } = openContext();
    const options = { allowedHosts: ['Example.Test'], timeout: '2s' };
    const refused = ['badexample.test', 'example.test.evil.test', 'evil.test'];
    const passed = ['example.test', 'cdn.example.test', 'a.cdn.example.test'];
    const [refusedErrors, passedErrors] = await Promise.all([refused, passed].map((hosts) => Promise.all(hosts.map((host) => rejectionOf(fetchFrom(run, `http://${host}/avatars/1.png`, options))))));

    refusedErrors.forEach((error, index) => assertUpstreamFailure(error, 'refused-host', refused[index]));
    passedErrors.forEach((error, index) => {
      const cause = findUpstreamError(error);

      assert.ok(cause, `${passed[index]}: ${error}`);
      assert.notEqual(cause.reason, 'refused-host', passed[index]);
    });
  });

  test('fetches a host whose name resolves to allowed networks only, through the lookup it has checked', async (t) => {
    const { run } = openContext({ networks: [LOOPBACK_NETWORK, '::1/128'] });
    const upstream = await createUpstream(t, answerPng);
    const result = await fetchFrom(run, `http://localhost:${upstream.port}/avatars/1.png`, { allowedHosts: ['localhost'] });

    assert.deepEqual(result.bytes, PNG);
    assert.equal(upstream.requests.length, 1);
  });

  test('rejects with "network" and the code of the socket when nothing listens on the port', async () => {
    const { run } = openContext();
    const port = await getFreePort();
    const error = await rejectionOf(fetchFrom(run, `http://${LOOPBACK}:${port}/avatars/1.png`));

    assert.equal(assertUpstreamFailure(error, 'network').code, 'ECONNREFUSED');
  });

  test('rejects with "network" an answer the upstream cuts off in the middle of its body', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200, { 'content-type': PNG_TYPE, 'content-length': String(PNG.length) });
      response.write(PNG.subarray(0, 4), () => request.socket.destroy());
    });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assertUpstreamFailure(error, 'network');
  });
});

describe('fetchExternal: the answer', () => {
  test('refuses a body over maxBytes, streamed without a length or declared over it', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      if (request.url === '/declared') {
        response.writeHead(200, { 'content-type': PNG_TYPE, 'content-length': String(MAX_BYTES * 10) });
        response.write(STREAM_CHUNK);
      } else {
        response.writeHead(200, { 'content-type': PNG_TYPE });
        streamForever(response);
      }
    });
    const { result: [streamed, declared], durationMs } = await timeIt(() => Promise.all(['/streamed', '/declared'].map((path) => rejectionOf(fetchFrom(run, `${upstream.url}${path}`, { maxBytes: MAX_BYTES })))));

    assert.equal(assertUpstreamFailure(streamed, 'too-large', 'streamed').status, 200);
    assert.equal(assertUpstreamFailure(declared, 'too-large', 'declared').status, 200);
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
  });

  test('reads a body that comes byte by byte in a heap which a list of its chunks would not fit', async (t) => {
    const { code, isWhole, stderr } = await readByteByByte(t, 'external');

    assert.deepEqual([code, isWhole], [0, true], stderr.slice(0, 500));
  });

  test('takes config.http.external.maxBytes and maxRedirects when the call names none', async (t) => {
    const { run } = openContext({ external: { maxBytes: PNG.length - 1, maxRedirects: 0 } });
    const upstream = await createUpstream(t, answerHops);
    const [large, moved] = await Promise.all(['/hops/0', '/hops/1'].map((path) => rejectionOf(fetchFrom(run, `${upstream.url}${path}`))));

    assertUpstreamFailure(large, 'too-large');
    assertUpstreamFailure(moved, 'too-many-redirects');
  });

  test('refuses a type that is not on its list and an answer without a type with "refused-type"', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200, request.url === '/html' ? { 'content-type': 'text/html' } : {});
      response.end('<p>not an image</p>');
    });
    const errors = await Promise.all(['/html', '/untyped'].map((path) => rejectionOf(fetchFrom(run, `${upstream.url}${path}`))));

    errors.forEach((error) => assert.equal(assertUpstreamFailure(error, 'refused-type').status, 200));
  });

  // The type of an answer without a Content-Type reads as null: a null on the list must not let such an answer in.
  test('never takes an answer without a type, not even for a null among allowedTypes', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200);
      response.end('<p>not an image</p>');
    });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`, { allowedTypes: [PNG_TYPE, null] }));

    assert.ok(error instanceof TypeError || findUpstreamError(error)?.reason === 'refused-type', String(error));
  });

  test('refuses a status that is not a success with "status" and that status', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(404, { 'content-type': PNG_TYPE });
      response.end(PNG);
    });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assert.equal(assertUpstreamFailure(error, 'status').status, 404);
  });
});

describe('fetchExternal: redirects', () => {
  test('follows maxRedirects redirects and refuses one more with "too-many-redirects"', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerHops);
    const result = await fetchFrom(run, `${upstream.url}/hops/2`, { maxRedirects: 2 });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/hops/3`, { maxRedirects: 2 }));

    assert.equal(result.url, `${upstream.url}/hops/0`);
    assert.deepEqual(result.bytes, PNG);
    assert.equal(assertUpstreamFailure(error, 'too-many-redirects').status, 302);
    assert.deepEqual(upstream.requests.map(({ path }) => path), ['/hops/2', '/hops/1', '/hops/0', '/hops/3', '/hops/2', '/hops/1']);
  });

  test('follows no redirect with maxRedirects 0', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerHops);
    const result = await fetchFrom(run, `${upstream.url}/hops/0`, { maxRedirects: 0 });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/hops/1`, { maxRedirects: 0 }));

    assert.deepEqual(result.bytes, PNG);
    assertUpstreamFailure(error, 'too-many-redirects');
    assert.deepEqual(upstream.requests.map(({ path }) => path), ['/hops/0', '/hops/1']);
  });

  test('resolves a relative Location against the hop that gave it', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      if (request.url === '/avatars/start') {
        redirect(response, 'final.png');
      } else {
        answerPng(request, response);
      }
    });
    const result = await fetchFrom(run, `${upstream.url}/avatars/start`);

    assert.equal(result.url, `${upstream.url}/avatars/final.png`);
    assert.deepEqual(upstream.requests.map(({ path }) => path), ['/avatars/start', '/avatars/final.png']);
  });

  test('follows a redirect from https to https', async (t) => {
    const { run } = openContext();

    trustCertificate(t, CERTIFICATE.cert);

    const upstream = await createUpstream(t, (request, response) => (request.url === '/start'
      ? redirect(response, `${upstream.url}/final.png`)
      : answerPng(request, response)), { secure: CERTIFICATE });
    const result = await fetchFrom(run, `${upstream.url}/start`);

    assert.equal(result.url, `${upstream.url}/final.png`);
    assert.deepEqual(result.bytes, PNG);
  });

  test('refuses a redirect from https to plain http with "invalid-url": the http address gets no request', async (t) => {
    const { run } = openContext();

    trustCertificate(t, CERTIFICATE.cert);

    const plain = await createUpstream(t, answerPng);
    const upstream = await createUpstream(t, (request, response) => redirect(response, `${plain.url}/swapped.png`), { secure: CERTIFICATE });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assert.equal(assertUpstreamFailure(error, 'invalid-url').status, 302);
    assert.equal(upstream.requests.length, 1);
    assert.deepEqual(plain.requests, []);
  });

  test('refuses a redirect without a Location with "invalid-url"', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(302);
      response.end();
    });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`));

    assert.equal(assertUpstreamFailure(error, 'invalid-url').status, 302);
  });
});

describe('fetchExternal: an answer that never comes', () => {
  test('settles with "network" a 101 with an upgrade nobody listens for, on the first hop and after a redirect', { timeout: QUICK_MS }, async (t) => {
    const { run, sink } = openContext();
    const server = await createRawServer(t, (path) => (path === '/moved'
      ? MOVED_ANSWER
      : UPGRADE_ANSWER));
    const errors = await Promise.all(['/upgrade', '/moved'].map((path) => rejectionOf(fetchFrom(run, `${server.url}${path}`))));

    errors.forEach((error) => assert.equal(assertUpstreamFailure(error, 'network').code, 'ECONNRESET'));
    assert.deepEqual(findLogLines(sink, FAILED_MESSAGE).map((line) => line.upstream.code), ['ECONNRESET', 'ECONNRESET']);
  });

  test('keeps out of the failure the host of an address from outside, which a lookup quotes', async () => {
    const { run } = openContext();
    const error = await rejectionOf(fetchFrom(run, `http://${USER_NAME}.${UNRESOLVABLE_SITE}/photo.png`, { allowedHosts: [UNRESOLVABLE_SITE] }));

    assert.equal(assertUpstreamFailure(error, 'network').code, 'ENOTFOUND');
    assert.equal(JSON.stringify(serializeError(error)).includes(USER_NAME), false);
  });
});

describe('fetchExternal: the deadline', () => {
  test('covers the body: an answer that stalls after its headers ends in "timeout" once the deadline has passed', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200, { 'content-type': PNG_TYPE });
      response.write(PNG.subarray(0, 4));
    });
    const { result: error, durationMs } = await timeIt(() => rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`, { timeout: SHORT_TIMEOUT })));

    assertUpstreamFailure(error, 'timeout');
    assert.ok(durationMs >= SHORT_TIMEOUT_MS - TIMER_SLACK_MS && durationMs < QUICK_MS, `${durationMs} ms`);
  });

  // A deadline for each hop would never fire here: every hop answers within it, and the chain would end in the image.
  test('is one for all the hops: a redirect does not start it again', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      setTimeout(() => answerHops(request, response), HOP_DELAY_MS);
    });
    const { result: error, durationMs } = await timeIt(() => rejectionOf(fetchFrom(run, `${upstream.url}/hops/3`, { timeout: HOPS_TIMEOUT })));

    assertUpstreamFailure(error, 'timeout');
    assert.ok(durationMs < HOP_DELAY_MS * 3, `${durationMs} ms`);
    assert.ok(upstream.requests.length <= 2, `${upstream.requests.length} requests`);
  });

  test('takes config.http.external.timeout when the call names none', async (t) => {
    const { run } = openContext({ external: { timeout: SHORT_TIMEOUT } });
    const upstream = await createUpstream(t, () => {});
    const { result: error, durationMs } = await timeIt(() => rejectionOf(fetchFrom(run, `${upstream.url}/avatars/1.png`)));

    assertUpstreamFailure(error, 'timeout');
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
  });
});

describe('fetchExternal: the log', () => {
  test('logs the call once with the host and not the path, which may name the user', async (t) => {
    const { run, sink } = openContext();
    const upstream = await createUpstream(t, answerPng);

    await fetchFrom(run, `${upstream.url}/avatars/${USER_NAME}/photo.png?user=${USER_NAME}#${USER_NAME}`);

    const [line, ...rest] = findLogLines(sink, REQUEST_MESSAGE);

    assert.deepEqual(rest, []);
    assert.equal(line.level, LOG_LEVEL.INFO);
    assert.ok(Number.isInteger(line.upstream.durationMs) && line.upstream.durationMs >= 0, String(line.upstream.durationMs));
    assert.deepEqual(line.upstream, {
      service: SERVICE,
      method: 'GET',
      url: `${upstream.url}/***?***`,
      status: 200,
      durationMs: line.upstream.durationMs,
      redirectCount: 0,
      byteLength: PNG.length,
    });
    assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
  });

  test('writes nothing of the address a redirect leads to', async (t) => {
    const { run, sink } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      if (request.url === '/start') {
        redirect(response, `/avatars/${USER_NAME}/photo.png`);
      } else {
        answerPng(request, response);
      }
    });

    await fetchFrom(run, `${upstream.url}/start`);

    const [line] = findLogLines(sink, REQUEST_MESSAGE);

    assert.equal(line.upstream.url, `${upstream.url}/***`);
    assert.equal(line.upstream.redirectCount, 1);
    assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
  });

  test('writes the host and not the path of an answer it refuses to the error and the log', async (t) => {
    const { run, sink } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<p>${USER_NAME}</p>`);
    });
    const error = await rejectionOf(fetchFrom(run, `${upstream.url}/avatars/${USER_NAME}/photo.png`));
    const cause = assertUpstreamFailure(error, 'refused-type');
    const [line] = findLogLines(sink, FAILED_MESSAGE);

    assert.equal(cause.url, `${upstream.url}/***`);
    assert.equal(line.upstream.url, `${upstream.url}/***`);
    assert.equal(line.upstream.reason, 'refused-type');
    assert.equal(JSON.stringify(cause).includes(USER_NAME), false);
    assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
  });

  test('writes nothing of the path of an address it refuses as invalid to the error or the log', async () => {
    const { run, sink } = openContext();
    const addresses = [
      `ftp://cdn.example.test/avatars/${USER_NAME}/photo.png`,
      `http://anna:p4ssw0rd@cdn.example.test/avatars/${USER_NAME}/photo.png`,
    ];
    const errors = await Promise.all(addresses.map((url) => rejectionOf(fetchFrom(run, url, { allowedHosts: ['cdn.example.test'] }))));

    errors.forEach((error, index) => {
      const cause = assertUpstreamFailure(error, 'invalid-url', addresses[index]);

      assert.equal(JSON.stringify(cause).includes(USER_NAME), false, `${addresses[index]} gave ${cause.url}`);
    });
    assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
  });
});

describe('fetchExternal: POST', () => {
  test('sends a POST with the headers it is given, their names in lower case, and its body whole with its length, never in chunks, and resolves with the address and the status of the answer', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerStatus(201, { location: '/messages/1' }));
    const result = await postTo(run, `${upstream.url}/wpush/v2/device-token`);
    const [request] = upstream.requests;

    assert.deepEqual(result, { url: `${upstream.url}/wpush/v2/device-token`, status: 201 });
    assert.equal(request.method, 'POST');
    assert.deepEqual(pick(request.headers, Object.keys(SENT_HEADERS)), SENT_HEADERS);
    assert.equal(request.headers['content-length'], String(PUSH_BODY.length));
    assert.equal(request.headers['transfer-encoding'], undefined);
    assert.equal(request.headers.accept, undefined);
    assert.deepEqual(request.body, PUSH_BODY);
  });

  test('sends a POST without a body with a length of 0', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerStatus(201));

    await postTo(run, `${upstream.url}/wpush`, { body: undefined, headers: { TTL: '0' } });

    const [request] = upstream.requests;

    assert.deepEqual([request.headers['content-length'], request.headers['transfer-encoding'], request.body.length], ['0', undefined, 0]);
  });

  test('reads nothing of the answer to a POST but its status: a body of any type that never ends does not hold it', { timeout: QUICK_MS }, async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => {
      response.writeHead(201, { 'content-type': 'text/html' });
      streamForever(response);
    });
    const { result, durationMs } = await timeIt(() => postTo(run, `${upstream.url}/wpush`));

    assert.deepEqual(result, { url: `${upstream.url}/wpush`, status: 201 });
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
  });

  test('refuses a status that is not a success with "status" and that status, as the push services answer a subscription that is gone, a key they refuse or a body too large', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => answerStatus(Number(request.url.slice(1)))(request, response));
    const errors = await Promise.all(REFUSALS.map((status) => rejectionOf(postTo(run, `${upstream.url}/${status}`))));

    errors.forEach((error, index) => assert.equal(assertUpstreamFailure(error, 'status', String(REFUSALS[index])).status, REFUSALS[index]));
  });

  test('follows no redirect of a POST, which would send its body to another address: each is "too-many-redirects" with its status, and the address it names gets nothing', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, (request, response) => (request.url === '/target'
      ? answerStatus(201)(request, response)
      : answerStatus(Number(request.url.slice(1)), { location: '/target' })(request, response)));
    const errors = await Promise.all(REDIRECTS.map((status) => rejectionOf(postTo(run, `${upstream.url}/${status}`))));

    errors.forEach((error, index) => assert.equal(assertUpstreamFailure(error, 'too-many-redirects', String(REDIRECTS[index])).status, REDIRECTS[index]));
    assert.deepEqual(upstream.requests.map(({ path }) => path).toSorted(), REDIRECTS.map((status) => `/${status}`).toSorted());
  });

  test('keeps the allow-list and the check of the address of a GET: a host off the list and a private address get no request', async (t) => {
    const upstream = await createUpstream(t, answerStatus(201));
    const [offList, privateAddress] = await Promise.all([
      rejectionOf(postTo(openContext().run, 'http://push.example.test/wpush')),
      rejectionOf(postTo(openContext({ networks: [] }).run, `${upstream.url}/wpush`)),
    ]);

    assertUpstreamFailure(offList, 'refused-host');
    assertUpstreamFailure(privateAddress, 'refused-address');
    assert.deepEqual(upstream.requests, []);
  });

  test('ends in "timeout" once the deadline has passed without an answer', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, () => {});
    const { result: error, durationMs } = await timeIt(() => rejectionOf(postTo(run, `${upstream.url}/wpush`, { timeout: SHORT_TIMEOUT })));

    assertUpstreamFailure(error, 'timeout');
    assert.ok(durationMs >= SHORT_TIMEOUT_MS - TIMER_SLACK_MS && durationMs < QUICK_MS, `${durationMs} ms`);
  });

  test('logs the POST once with its method, the site of the address and the status, and no length of an answer it has not read', async (t) => {
    const { run, sink } = openContext();
    const upstream = await createUpstream(t, answerStatus(201));

    await postTo(run, `${upstream.url}/wpush/v2/${USER_NAME}`);

    const [line, ...rest] = findLogLines(sink, REQUEST_MESSAGE);

    assert.deepEqual(rest, []);
    assert.deepEqual(line.upstream, {
      service: PUSH_SERVICE,
      method: 'POST',
      url: `${upstream.url}/***`,
      status: 201,
      durationMs: line.upstream.durationMs,
      redirectCount: 0,
    });
    assert.equal(JSON.stringify(sink.lines).includes(USER_NAME), false);
  });

  test('sends the headers it is given with a GET too, over the ones it writes itself', async (t) => {
    const { run } = openContext();
    const upstream = await createUpstream(t, answerPng);

    await fetchFrom(run, `${upstream.url}/avatars/1.png`, { headers: { 'User-Agent': 'nfs-test' } });

    const [request] = upstream.requests;

    assert.deepEqual([request.headers['user-agent'], request.headers.accept, request.headers['accept-encoding']], ['nfs-test', PNG_TYPE, 'identity']);
  });
});

// No private network is let through here: a check that let a wrong option pass must not reach a port of this machine.
describe('fetchExternal: options', () => {
  const URL_TEXT = `http://${LOOPBACK}/avatars/1.png`;

  test('requires options with the name of the service', async () => {
    const { run } = openContext({ networks: [] });
    const refused = [undefined, null, { ...ALLOWED }, { ...ALLOWED, service: '' }, { ...ALLOWED, service: 1 }];

    await Promise.all(refused.map((options) => assert.rejects(run(() => fetchExternal(URL_TEXT, options)), {
      name: 'TypeError',
      message: /requires options with the name of the service/,
    }, JSON.stringify(options))));
  });

  test('requires allowedHosts: a non-empty list of hosts', async () => {
    const { run } = openContext({ networks: [] });
    const refused = [undefined, [], [''], 'example.test', [1], ['example.test', null]];

    await Promise.all(refused.map((allowedHosts) => assert.rejects(fetchFrom(run, URL_TEXT, { allowedHosts }), {
      name: 'TypeError',
      message: /requires allowedHosts/,
    }, JSON.stringify(allowedHosts))));
  });

  test('requires allowedTypes: media types in lower case and without parameters', async () => {
    const { run } = openContext({ networks: [] });
    const refused = [undefined, [], ['image/png; charset=binary'], ['Image/PNG'], ['png'], PNG_TYPE, [PNG_TYPE, 1]];

    await Promise.all(refused.map((allowedTypes) => assert.rejects(fetchFrom(run, URL_TEXT, { allowedTypes }), {
      name: 'TypeError',
      message: /requires allowedTypes/,
    }, JSON.stringify(allowedTypes))));
  });

  test('requires maxBytes above zero, maxRedirects not below zero and a timeout above zero', async () => {
    const { run } = openContext({ networks: [] });
    const refused = [{ maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: '64' }, { maxRedirects: -1 }, { maxRedirects: 0.5 }];

    await Promise.all(refused.map((options) => assert.rejects(fetchFrom(run, URL_TEXT, options), {
      name: 'TypeError',
      message: /requires maxBytes above zero and maxRedirects not below zero/,
    }, JSON.stringify(options))));
    await assert.rejects(fetchFrom(run, URL_TEXT, { timeout: '0s' }), { name: 'TypeError', message: /requires a timeout above zero/ });
    await assert.rejects(fetchFrom(run, URL_TEXT, { timeout: '5 min' }), TypeError);
  });

  test('requires method GET or POST, and headers as a plain object', async () => {
    const { run } = openContext({ networks: [] });

    await Promise.all(['PUT', 'post', 'DELETE', '', 42, null].map((method) => assert.rejects(fetchFrom(run, URL_TEXT, { method }), {
      name: 'TypeError',
      message: /requires method GET or POST/,
    }, String(method))));
    await Promise.all(['TTL: 60', ['TTL', '60']].map((headers) => assert.rejects(postTo(run, URL_TEXT, { headers }), {
      name: 'TypeError',
      message: /requires headers to be a plain object/,
    }, JSON.stringify(headers))));
  });

  test('sends a body with POST alone, and that body as bytes', async () => {
    const { run } = openContext({ networks: [] });

    await assert.rejects(fetchFrom(run, URL_TEXT, { body: PUSH_BODY }), { name: 'TypeError', message: /sends a body with POST alone/ });
    await Promise.all(['text', [1, 2], { bytes: PUSH_BODY }, 42].map((body) => assert.rejects(postTo(run, URL_TEXT, { body }), {
      name: 'TypeError',
      message: /requires body, what a POST sends, to be a Buffer/,
    }, JSON.stringify(body))));
  });

  test('refuses for a POST the options of an answer it does not read and of a redirect it does not follow', async () => {
    const { run } = openContext({ networks: [] });
    const refused = [{ allowedTypes: [PNG_TYPE] }, { maxBytes: 64 }, { maxRedirects: 1 }, { maxRedirects: -1 }];

    await Promise.all(refused.map((options) => assert.rejects(postTo(run, URL_TEXT, options), {
      name: 'TypeError',
      message: /reads no answer of a POST and follows no redirect of it/,
    }, JSON.stringify(options))));
    await assert.rejects(postTo(run, URL_TEXT, { maxRedirects: 0 }), (error) => assertUpstreamFailure(error, 'refused-address') instanceof UpstreamError);
  });

  test('requires config.http.external.allowedPrivateNetworks to be a list of CIDR blocks', async () => {
    const { run } = openContext({ networks: [LOOPBACK] });

    await assert.rejects(fetchFrom(run, URL_TEXT), {
      name: 'TypeError',
      message: 'config.http.external.allowedPrivateNetworks must be a list of CIDR blocks',
    });
  });
});
