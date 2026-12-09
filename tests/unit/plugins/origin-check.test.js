import { defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { buildTestApp, errorBody } from '#root/tests/helper/app.js';
import { SITE_TEST_ENV, TEST_ENV } from '#root/tests/helper/config.js';
import { buildOpenApp, issueFor } from '#root/tests/helper/guard.js';
import { sendRawRequest } from '#root/tests/helper/socket.js';
import { upgradeRaw } from '#root/tests/helper/websocket.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PROBE_URL = '/origin-probe';
const PING_URL = '/api/v1/system/ping';
const LOG_URL = '/api/v1/log/error';
const ENCODED_LOG_URL = '/%61pi/v1/log/error';
const UNKNOWN_URL = '/origin-probe/unknown';
const CROSS_SITE_URL = '/origin-probe/cross-site';

const APP_ORIGIN = `https://${TEST_ENV.APP_HOST}`;
const FRONTEND_ORIGIN = 'http://localhost:5173';
const FOREIGN_ORIGIN = 'https://evil.test';
const PROVIDER_ORIGIN = 'https://appleid.apple.com';

const SITE_ORIGIN = `https://${SITE_TEST_ENV.APP_SITE_HOST}`;
const SIBLING_ORIGIN = 'https://blog.app.test';

const MUTATING_METHODS = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json' });
const PROBE_BODY = Object.freeze({ name: 'probe' });

const LINE_BREAK = '\r\n';
const HEAD_END = '\r\n\r\n';
const ANNOUNCED_BYTES = 1000;

const SOCKET_URL = '/api/v1/origin-socket';
const SWITCHING_PROTOCOLS = 101;
const SANDBOXED_ORIGIN = 'null';

const ID_SCHEMA = createSchema({ properties: { id: { type: 'integer' } } }).response(200, { data: ['id'] }).build();

async function buildProbeApp(t, env = {}) {
  const fastify = await buildTestApp({ env: { APP_CORS_ORIGINS: FRONTEND_ORIGIN, ...env } });
  const calls = { hooks: 0, handlers: 0 };

  t.after(() => fastify.close());

  async function countHook() {
    calls.hooks += 1;
  }

  async function countHandler() {
    calls.handlers += 1;

    return { isDone: true };
  }

  // Fastify writes the methods of a route back into the list it is given: a frozen one fails the declaration.
  fastify.route({
    method: [...MUTATING_METHODS],
    url: PROBE_URL,
    onRequest: countHook,
    handler: countHandler,
  });

  return { fastify, calls };
}

function answerCrossSite() {
  return { isDone: true };
}

async function buildCrossSiteApp(t, crossSiteOrigins = [PROVIDER_ORIGIN]) {
  const probe = await buildProbeApp(t);

  await probe.fastify.register(async (scope) => {
    scope.route({
      method: [...MUTATING_METHODS],
      url: CROSS_SITE_URL,
      security: { auth: false, crossSiteOrigins },
      handler: answerCrossSite,
    });
  });

  return probe;
}

function send(fastify, method, headers, { url = PROBE_URL, payload = PROBE_BODY } = {}) {
  return fastify.inject({
    method,
    url,
    headers,
    payload,
  });
}

function sendAll(fastify, headerSets, options) {
  return Promise.all(MUTATING_METHODS.flatMap((method) => headerSets.map((headers) => send(fastify, method, headers, options))));
}

function readStatuses(responses) {
  return responses.map((response) => response.statusCode);
}

function assertRefused(responses) {
  responses.forEach((response) => {
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), errorBody(response, 'ORIGIN_ERROR', 'Origin is not allowed'));
  });
}

function toAnnouncedPost(origin) {
  const head = [
    `POST ${PROBE_URL} HTTP/1.1`,
    `Host: ${TEST_ENV.APP_HOST}`,
    `Origin: ${origin}`,
    'Content-Type: application/json',
    `Content-Length: ${ANNOUNCED_BYTES}`,
    'Connection: close',
  ];

  return `${head.join(LINE_BREAK)}${HEAD_END}`;
}

function pong() {
  return { id: 1 };
}

// Peers are cut before the close of the app, which would wait for them: node:test runs t.after hooks in the order they came.
async function buildSocketProbe(t, env = {}) {
  const peers = new Set();

  t.after(() => peers.forEach((peer) => peer.destroy()));

  const fastify = await buildOpenApp(t, { env: { APP_CORS_ORIGINS: FRONTEND_ORIGIN, ...env } });
  const security = { auth: true, rateLimit: fastify.config.rateLimit.routes.stream };

  fastify.get(SOCKET_URL, { websocket: true, security }, defineSocket({ messages: { ping: { schema: ID_SCHEMA, handler: pong } } }));
  await fastify.listen({ host: '127.0.0.1', port: 0 });

  async function upgrade(headers) {
    const answer = await upgradeRaw(fastify.server.address().port, { path: SOCKET_URL, headers: { ...issueFor(fastify).headers, ...headers } });

    if (answer.statusCode === SWITCHING_PROTOCOLS) {
      peers.add(answer);
    }

    return answer;
  }

  return { fastify, upgrade };
}

describe('origin check plugin: a mutating request', () => {
  test('with a foreign Origin is refused with 403 ORIGIN_ERROR for POST, PUT, PATCH and DELETE alike, before the onRequest hook of the route and the handler run', async (t) => {
    const { fastify, calls } = await buildProbeApp(t);
    const responses = await sendAll(fastify, [{ origin: FOREIGN_ORIGIN }]);

    assert.equal(responses.length, MUTATING_METHODS.length);
    assertRefused(responses);
    assert.deepEqual(calls, { hooks: 0, handlers: 0 });
  });

  test('with a foreign Origin is refused before its body is read: one over the body limit and broken JSON get the 403, where without Origin they get 413 and 400', async (t) => {
    const { fastify, calls } = await buildProbeApp(t);
    const oversized = { payload: JSON.stringify({ text: 'x'.repeat(fastify.config.app.bodyLimit) }) };
    const broken = { payload: '{"name":' };
    const foreign = { ...JSON_HEADERS, origin: FOREIGN_ORIGIN };
    const [foreignOversized, foreignBroken, oversizedAlone, brokenAlone] = await Promise.all([
      send(fastify, 'POST', foreign, oversized),
      send(fastify, 'PUT', foreign, broken),
      send(fastify, 'POST', JSON_HEADERS, oversized),
      send(fastify, 'PUT', JSON_HEADERS, broken),
    ]);

    assertRefused([foreignOversized, foreignBroken]);
    assert.deepEqual(readStatuses([oversizedAlone, brokenAlone]), [413, 400]);
    assert.deepEqual(calls, { hooks: 2, handlers: 0 });
  });

  test('with a foreign Origin is answered before its body arrives: a POST over a socket that announces a body and sends none gets the 403 at once', async (t) => {
    const { fastify, calls } = await buildProbeApp(t);

    await fastify.listen({ host: '127.0.0.1', port: 0 });

    const received = await sendRawRequest(fastify.server.address().port, toAnnouncedPost(FOREIGN_ORIGIN));
    const [head, body] = received.split(HEAD_END);

    assert.match(head, /^HTTP\/1\.1 403 /);
    assert.equal(JSON.parse(body).code, 'ORIGIN_ERROR');
    assert.deepEqual(calls, { hooks: 0, handlers: 0 });
  });

  test('passes with the origin of the app, with an origin of APP_CORS_ORIGINS, and without Origin and Referer, as a client that is no browser sends it', async (t) => {
    const { fastify, calls } = await buildProbeApp(t);
    const headerSets = [{ origin: APP_ORIGIN }, { origin: FRONTEND_ORIGIN }, {}];
    const responses = await sendAll(fastify, headerSets);

    assert.deepEqual(readStatuses(responses), responses.map(() => 200));
    assert.deepEqual(calls, { hooks: responses.length, handlers: responses.length });
  });

  test('passes with the origin of the frontend of APP_SITE_HOST, and is refused with 403 ORIGIN_ERROR from a host beside it that no list names, though that host is of the same site', async (t) => {
    const { fastify, calls } = await buildProbeApp(t, SITE_TEST_ENV);
    const [site, sibling] = await Promise.all([SITE_ORIGIN, SIBLING_ORIGIN].map((origin) => sendAll(fastify, [{ origin }])));

    assert.deepEqual(readStatuses(site), site.map(() => 200));
    assertRefused(sibling);
    assert.deepEqual(calls, { hooks: site.length, handlers: site.length });
  });

  test('without Origin is judged by the origin of its Referer, and an Origin outweighs the Referer', async (t) => {
    const { fastify } = await buildProbeApp(t);
    const cases = [
      [{ referer: `${FOREIGN_ORIGIN}/page` }, 403],
      [{ referer: `${APP_ORIGIN}/orders/42?tab=items` }, 200],
      [{ referer: `${FRONTEND_ORIGIN}/settings#profile` }, 200],
      [{ origin: FOREIGN_ORIGIN, referer: `${APP_ORIGIN}/orders/42` }, 403],
      [{ origin: APP_ORIGIN, referer: `${FOREIGN_ORIGIN}/page` }, 200],
    ];
    const responses = await Promise.all(cases.map(([headers]) => send(fastify, 'POST', headers)));

    assert.deepEqual(readStatuses(responses), cases.map(([, statusCode]) => statusCode));
  });

  test('with an Origin that names no origin, or the host of the app under another scheme or port, is refused, and one with the default port or in capitals passes as the origin of the app', async (t) => {
    const { fastify } = await buildProbeApp(t);
    const refused = ['null', 'not an origin', `http://${TEST_ENV.APP_HOST}`, `${APP_ORIGIN}:8443`, `https://${TEST_ENV.APP_HOST}.evil.test`];
    const passed = [`${APP_ORIGIN}:443`, APP_ORIGIN.toUpperCase()];
    const responses = await Promise.all([...refused, ...passed].map((origin) => send(fastify, 'PATCH', { origin })));

    assertRefused(responses.slice(0, refused.length));
    assert.deepEqual(readStatuses(responses.slice(refused.length)), passed.map(() => 200));
  });

  test('with a foreign Origin is refused on any path: /%61pi, which the router reads as /api, and a path no route takes', async (t) => {
    const { fastify } = await buildProbeApp(t);
    const [encoded, unknown, encodedAlone, unknownAlone] = await Promise.all([
      send(fastify, 'POST', { origin: FOREIGN_ORIGIN }, { url: ENCODED_LOG_URL }),
      send(fastify, 'DELETE', { origin: FOREIGN_ORIGIN }, { url: UNKNOWN_URL }),
      send(fastify, 'POST', {}, { url: ENCODED_LOG_URL }),
      send(fastify, 'DELETE', {}, { url: UNKNOWN_URL }),
    ]);

    assertRefused([encoded, unknown]);
    assert.deepEqual([encodedAlone, unknownAlone].map((response) => [response.statusCode, response.json().code]), [
      [401, 'AUTHENTICATION_ERROR'],
      [404, 'NOT_FOUND_ERROR'],
    ]);
  });
});

describe('origin check plugin: a route with security.crossSiteOrigins', () => {
  test('lets an origin of its list in for every method it takes, as the browser writes it or in capitals or with the default port, and by the Referer of that page without Origin, beside the origins the app takes and a request without Origin', async (t) => {
    const { fastify } = await buildCrossSiteApp(t);
    const headerSets = [
      { origin: PROVIDER_ORIGIN },
      { origin: PROVIDER_ORIGIN.toUpperCase() },
      { origin: `${PROVIDER_ORIGIN}:443` },
      { referer: `${PROVIDER_ORIGIN}/auth/authorize?response_mode=form_post` },
      { origin: APP_ORIGIN },
      { origin: FRONTEND_ORIGIN },
      {},
    ];
    const responses = await sendAll(fastify, headerSets, { url: CROSS_SITE_URL });

    assert.deepEqual(readStatuses(responses), responses.map(() => 200));
  });

  test('refuses there with 403 ORIGIN_ERROR every other origin: a foreign one, another host of the provider, its host over plain http or on another port, and the Origin "null" of a sandboxed page', async (t) => {
    const { fastify } = await buildCrossSiteApp(t);
    const origins = [FOREIGN_ORIGIN, 'https://idmsa.apple.com', 'http://appleid.apple.com', `${PROVIDER_ORIGIN}:8443`, SANDBOXED_ORIGIN];
    const responses = await sendAll(fastify, origins.map((origin) => ({ origin })), { url: CROSS_SITE_URL });

    assert.equal(responses.length, MUTATING_METHODS.length * origins.length);
    assertRefused(responses);
  });

  test('lets an origin of its list into that route alone: the probe route, a route of the API and a path no route takes refuse it with 403 ORIGIN_ERROR, before the hook and the handler of the probe run', async (t) => {
    const { fastify, calls } = await buildCrossSiteApp(t);
    const responses = await Promise.all([
      ...MUTATING_METHODS.map((method) => send(fastify, method, { origin: PROVIDER_ORIGIN })),
      send(fastify, 'POST', { origin: PROVIDER_ORIGIN }, { url: LOG_URL }),
      send(fastify, 'DELETE', { origin: PROVIDER_ORIGIN }, { url: UNKNOWN_URL }),
    ]);

    assertRefused(responses);
    assert.deepEqual(calls, { hooks: 0, handlers: 0 });
  });

  test('judges by the list the route was declared with: an origin added to that list later is still refused', async (t) => {
    const crossSiteOrigins = [PROVIDER_ORIGIN];
    const { fastify } = await buildCrossSiteApp(t, crossSiteOrigins);

    crossSiteOrigins.push(FOREIGN_ORIGIN);

    const [listed, added] = await Promise.all([PROVIDER_ORIGIN, FOREIGN_ORIGIN].map((origin) => send(fastify, 'POST', { origin }, { url: CROSS_SITE_URL })));

    assert.equal(listed.statusCode, 200);
    assertRefused([added]);
  });
});

describe('origin check plugin: a request that changes nothing', () => {
  test('with a foreign Origin is not refused for GET, HEAD and OPTIONS: the browser lets the page read none of their answers', async (t) => {
    const { fastify } = await buildProbeApp(t);
    const responses = await Promise.all([
      fastify.inject({ url: PING_URL, headers: { origin: FOREIGN_ORIGIN } }),
      fastify.inject({ method: 'HEAD', url: PING_URL, headers: { origin: FOREIGN_ORIGIN } }),
      fastify.inject({ method: 'OPTIONS', url: LOG_URL, headers: { origin: FOREIGN_ORIGIN, 'access-control-request-method': 'POST' } }),
    ]);

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.headers['access-control-allow-origin']]),
      [[200, undefined], [200, undefined], [204, undefined]],
    );
  });
});

describe('origin check plugin: a WebSocket upgrade', () => {
  test('with a foreign Origin, or the Origin "null" of a sandboxed page, is refused with 403 ORIGIN_ERROR before the 101, though its token is valid, and the server ends the connection with a FIN', async (t) => {
    const { fastify, upgrade } = await buildSocketProbe(t);
    const answers = await Promise.all([FOREIGN_ORIGIN, SANDBOXED_ORIGIN].map((origin) => upgrade({ origin })));

    answers.forEach((answer) => {
      assert.deepEqual([answer.statusCode, JSON.parse(answer.body), answer.isEnded], [403, errorBody(answer, 'ORIGIN_ERROR', 'Origin is not allowed'), true]);
    });
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('with the origin of the app, an origin of APP_CORS_ORIGINS, or without Origin, as a client that is no browser connects, opens the socket', async (t) => {
    const { fastify, upgrade } = await buildSocketProbe(t);
    const answers = await Promise.all([{ origin: APP_ORIGIN }, { origin: FRONTEND_ORIGIN }, {}].map((headers) => upgrade(headers)));

    assert.deepEqual(answers.map((answer) => answer.statusCode), answers.map(() => SWITCHING_PROTOCOLS));
    assert.equal(fastify.realtime.countConnections(), answers.length);
  });

  test('with the origin of the frontend of APP_SITE_HOST opens the socket, and from a host beside it that no list names is refused with 403 ORIGIN_ERROR before the 101', async (t) => {
    const { fastify, upgrade } = await buildSocketProbe(t, SITE_TEST_ENV);
    const [site, sibling] = await Promise.all([SITE_ORIGIN, SIBLING_ORIGIN].map((origin) => upgrade({ origin })));

    assert.equal(site.statusCode, SWITCHING_PROTOCOLS);
    assert.deepEqual([sibling.statusCode, JSON.parse(sibling.body), sibling.isEnded], [403, errorBody(sibling, 'ORIGIN_ERROR', 'Origin is not allowed'), true]);
    assert.equal(fastify.realtime.countConnections(), 1);
  });
});
