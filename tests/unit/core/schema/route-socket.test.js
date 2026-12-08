import { createRateLimitConfig } from '#config/rate-limit.js';
import { createSchema } from '#core/schema/create-schema.js';
import {
  assertRouteContract,
  AUTH_DECORATOR,
  createRouteHook,
  hasTypedData,
  RATE_LIMIT_DECORATOR,
  SCOPES_DECORATOR,
  SOCKET_DECORATOR,
  SOCKET_HANDLER,
} from '#core/schema/route.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SCOPE } from '#enums/scope.js';
import useSwagger from '#root/src/plugins/200.swagger.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { DEV_ENV } from '#root/tests/helper/guard.js';
import { errorEnvelope, successEnvelope } from '#schemas/common/envelope.js';
import { json } from '#schemas/common/field.js';
import * as userSchema from '#schemas/entity/user.js';
import { freezeDeep } from '#utils/object.js';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PREFIXES = Object.freeze({ apiPrefix: '/api', healthPrefix: '/health' });
const SOCKET_URL = '/api/v1/socket';
const FREE_URL = '/socket';
const ITEMS_URL = '/api/v1/items';

const STREAM_LIMIT = createRateLimitConfig().routes.stream;
const SOCKET_SECURITY = Object.freeze({ auth: true, rateLimit: STREAM_LIMIT });
const PUBLIC = Object.freeze({ auth: false });

const ITEM = Object.freeze({ type: 'object', properties: { id: { type: 'integer' } } });
const AFTER_QUERY = freezeDeep({ type: 'object', properties: { after: { type: 'string', maxLength: 36 } } });

const WS_HANDLER = 'names wsHandler, which skips defineSocket(): declare a socket route with websocket: true and the handler of defineSocket()';
const SOCKET_FORM = 'has websocket other than true, the one form it takes';
const RAW_HANDLER = 'has websocket: true and a handler defineSocket() did not build: the plugin would hand it a raw socket, outside the limits, the session checks and the hub of the kit';
const STRAY_HANDLER = 'has a handler of defineSocket() without websocket: true: Fastify would call it with (request, reply)';
const SOCKET_WITHOUT_AUTH = 'has websocket: true without auth: true: the hub keeps a socket by its user and session';
const SOCKET_UNLIMITED = 'has websocket: true without a limit of its own in security.rateLimit: the tier would count a loop of reconnects against the rest of the API, and false would count nothing; config.rateLimit.routes.stream fits';
const SOCKET_OUT_OF_REACH = 'has websocket: true and is out of reach of the websocket plugin, which serves the sockets of what is declared after it, in scopes opened after it';
const LIMIT_OUT_OF_REACH = 'has security.rateLimit and is out of reach of the rate-limit plugin, which limits what is declared after it, in scopes opened after it';
const SECURITY_FORM = 'requires security: { auth: true } or, for a public route, security: { auth: false }';
const LIMIT_FORM = 'security.rateLimit requires false, or { max, window } with an optional ban, and key or bodyKey';
const NO_RESPONSE = /has no response schema/;
const UNDECLARED_ROOM = 'has the path parameter "roomId", which the properties of its params schema do not name: declare it, such as by .params() of createSchema(), so that a malformed value is a 404 and never reaches the handler';

// What @fastify/websocket and Fastify refuse themselves.
const GET_ONLY = 'websocket handler can only be declared in GET method';
const GET_BODY = Object.freeze({ code: 'FST_ERR_ROUTE_BODY_VALIDATION_SCHEMA_NOT_SUPPORTED' });

const MALFORMED_FLAGS = Object.freeze([false, null, 1, 'true', {}]);

function socketPartMessage(part) {
  return `has websocket: true and a "${part}" schema: an upgrade has no body and answers no JSON, and defineSocket() checks and filters each message by schemas of its own`;
}

function createSocketHandler(opened = []) {
  function serveSocket(socket, request) {
    opened.push(request.query);
  }

  serveSocket[SOCKET_HANDLER] = true;

  return serveSocket;
}

function asJsonResponse(schema) {
  return { content: { 'application/json': { schema } } };
}

function answerItem() {
  return { id: 1 };
}

function createSocketRoute(overrides = {}) {
  return {
    method: 'GET',
    url: SOCKET_URL,
    websocket: true,
    security: SOCKET_SECURITY,
    handler: createSocketHandler(),
    ...overrides,
  };
}

function createRouteApp(t) {
  const fastify = Fastify();

  t.after(() => fastify.close());
  fastify.addHook('onRoute', createRouteHook(PREFIXES));
  fastify.decorateRequest(AUTH_DECORATOR, null);
  fastify.decorateRequest(RATE_LIMIT_DECORATOR, null);

  return fastify;
}

async function createSocketApp(t) {
  const fastify = createRouteApp(t);

  fastify.decorateRequest(SOCKET_DECORATOR, null);
  await fastify.register(websocket);

  return fastify;
}

function hasRoutes(fastify, url) {
  return ['GET', 'HEAD'].map((method) => fastify.hasRoute({ method, url }));
}

function assertRefusedRoute(fastify, routeOptions, reason) {
  const { method, url } = { ...createSocketRoute(), ...routeOptions };

  assert.throws(() => fastify.route(createSocketRoute(routeOptions)), { name: 'Error', message: `Route ${method} ${url} ${reason}` });
  assert.deepEqual(hasRoutes(fastify, url), [false, false], reason);
}

describe('createRouteHook: a socket route', () => {
  test('the hook takes a socket route and its HEAD twin, under a prefix or not, and sees the handler of defineSocket() on both: Fastify gives the twin the options its author wrote, and the plugin swaps the handler after the hook', async (t) => {
    const fastify = createRouteApp(t);
    const handler = createSocketHandler();
    const seenByHook = [];
    const kept = [];

    fastify.addHook('onRoute', (routeOptions) => {
      seenByHook.push([routeOptions.method, routeOptions.websocket, routeOptions.handler === handler]);
    });
    fastify.decorateRequest(SOCKET_DECORATOR, null);
    await fastify.register(websocket);
    fastify.addHook('onRoute', (routeOptions) => {
      kept.push([routeOptions.method, routeOptions.handler[SOCKET_HANDLER] === true]);
    });
    fastify.get(SOCKET_URL, { websocket: true, security: SOCKET_SECURITY }, handler);
    fastify.get(FREE_URL, { websocket: true, security: SOCKET_SECURITY }, handler);

    assert.deepEqual(seenByHook, [['GET', true, true], ['HEAD', true, true], ['GET', true, true], ['HEAD', true, true]]);
    assert.deepEqual(kept, [['GET', false], ['HEAD', false], ['GET', false], ['HEAD', false]]);
    assert.deepEqual([SOCKET_URL, FREE_URL].flatMap((url) => hasRoutes(fastify, url)), [true, true, true, true]);
  });

  test('the plugin serves a socket route the hook takes, with the guarded copy of its schema: an upgrade reaches the handler with its query, and a plain GET or HEAD gets 404', async (t) => {
    const fastify = await createSocketApp(t);
    const opened = [];

    fastify.get(SOCKET_URL, { websocket: true, security: SOCKET_SECURITY, schema: { querystring: AFTER_QUERY } }, createSocketHandler(opened));
    await fastify.ready();

    const client = await fastify.injectWS(`${SOCKET_URL}?after=c7`);

    // Before the app closes: its close sends a close frame, and the server side of an injected socket then waits out
    // the 30 s closeTimeout of ws.
    client.terminate();

    const responses = await Promise.all(['GET', 'HEAD'].map((method) => fastify.inject({ method, url: SOCKET_URL })));

    assert.deepEqual(opened.map((query) => ({ ...query })), [{ after: 'c7' }]);
    assert.deepEqual(responses.map((response) => response.statusCode), [404, 404]);
  });

  test('the hook takes scopes and the schemas of params, querystring and headers on a socket route', async (t) => {
    const fastify = await createSocketApp(t);
    const schema = freezeDeep({
      params: { type: 'object', properties: { roomId: { type: 'string', maxLength: 36 } } },
      querystring: AFTER_QUERY,
      headers: { type: 'object', properties: { 'x-page': { type: 'string', maxLength: 36 } } },
    });

    fastify.decorateRequest(SCOPES_DECORATOR, null);
    fastify.get(`${SOCKET_URL}/:roomId`, { websocket: true, security: { ...SOCKET_SECURITY, scopes: [SCOPE.GROUPS_READ] }, schema }, createSocketHandler());

    assert.deepEqual(hasRoutes(fastify, `${SOCKET_URL}/:roomId`), [true, true]);
  });

  test('the hook leaves a socket route out of the API docs, one with a schema of its own too, without writing into the schema of its author', async (t) => {
    const fastify = createRouteApp(t);

    fastify.decorate('config', createTestConfig({ env: DEV_ENV }));
    fastify.decorateRequest(SOCKET_DECORATOR, null);
    await fastify.register(websocket);
    await fastify.register(useSwagger);
    fastify.get(SOCKET_URL, { websocket: true, security: SOCKET_SECURITY, schema: freezeDeep({ querystring: AFTER_QUERY }) }, createSocketHandler());
    fastify.get(`${SOCKET_URL}/bare`, { websocket: true, security: SOCKET_SECURITY }, createSocketHandler());
    fastify.get(ITEMS_URL, { security: PUBLIC, schema: { response: { 200: successEnvelope(ITEM) } } }, answerItem);
    await fastify.ready();

    assert.deepEqual(Object.keys(fastify.swagger().paths), [ITEMS_URL]);
  });

  test('the hook refuses wsHandler on any route, beside websocket: true or alone, under a prefix or not', async (t) => {
    const fastify = await createSocketApp(t);

    assertRefusedRoute(fastify, { wsHandler: createSocketHandler(), handler: answerItem }, WS_HANDLER);
    assertRefusedRoute(fastify, {
      url: FREE_URL, websocket: undefined, security: undefined, wsHandler: createSocketHandler(), handler: answerItem,
    }, WS_HANDLER);
  });

  test('the hook refuses websocket of any value but true, the one form it takes, and takes a route without it', async (t) => {
    const fastify = await createSocketApp(t);

    MALFORMED_FLAGS.forEach((websocketFlag) => {
      assertRefusedRoute(fastify, { url: FREE_URL, websocket: websocketFlag }, SOCKET_FORM);
    });
    fastify.get(FREE_URL, { websocket: undefined, security: PUBLIC }, answerItem);

    assert.deepEqual(hasRoutes(fastify, FREE_URL), [true, true]);
  });

  test('the hook takes websocket: true only with the handler of defineSocket(), and that handler only with websocket: true, whatever the method', async (t) => {
    const fastify = await createSocketApp(t);

    assertRefusedRoute(fastify, { handler: answerItem }, RAW_HANDLER);
    assertRefusedRoute(fastify, { url: FREE_URL, handler: answerItem }, RAW_HANDLER);
    assertRefusedRoute(fastify, { websocket: undefined }, STRAY_HANDLER);
    assertRefusedRoute(fastify, { url: FREE_URL, websocket: undefined, security: undefined }, STRAY_HANDLER);
    assert.throws(
      () => fastify.post(FREE_URL, { security: PUBLIC }, createSocketHandler()),
      { name: 'Error', message: `Route POST ${FREE_URL} ${STRAY_HANDLER}` },
    );
  });

  test('the hook refuses a socket route without auth: true, a route outside the prefixes without security too', async (t) => {
    const fastify = await createSocketApp(t);

    assertRefusedRoute(fastify, { security: { auth: false, rateLimit: STREAM_LIMIT } }, SOCKET_WITHOUT_AUTH);
    assertRefusedRoute(fastify, { url: FREE_URL, security: undefined }, SOCKET_WITHOUT_AUTH);
  });

  test('the hook refuses a socket route without a limit of its own: none at all or false', async (t) => {
    const fastify = await createSocketApp(t);

    assertRefusedRoute(fastify, { security: { auth: true } }, SOCKET_UNLIMITED);
    assertRefusedRoute(fastify, { url: FREE_URL, security: { auth: true, rateLimit: false } }, SOCKET_UNLIMITED);
  });

  test('the hook refuses a response schema on a socket route, and a body schema Fastify refuses on GET before it', async (t) => {
    const fastify = await createSocketApp(t);
    const checkRoute = createRouteHook(PREFIXES);
    const body = { type: 'object', properties: { roomId: { type: 'string', maxLength: 36 } } };

    assertRefusedRoute(fastify, { schema: { response: { 200: successEnvelope(ITEM) } } }, socketPartMessage('response'));
    assertRefusedRoute(fastify, { url: FREE_URL, schema: { querystring: AFTER_QUERY, response: {} } }, socketPartMessage('response'));
    assert.throws(() => fastify.route(createSocketRoute({ url: FREE_URL, schema: { body } })), GET_BODY);
    assert.throws(
      () => checkRoute(createSocketRoute({ schema: { body } })),
      { name: 'Error', message: `Route GET ${SOCKET_URL} ${socketPartMessage('body')}` },
    );
  });

  test('the hook refuses a socket route out of reach of the websocket plugin: on an instance it has not reached, and in a scope opened before it however late the route is declared', async (t) => {
    const lone = createRouteApp(t);
    const fastify = createRouteApp(t);
    let early;

    await lone.register(websocket);
    await fastify.register(async (scope) => {
      early = scope;
    }, { prefix: '/early' });
    fastify.decorateRequest(SOCKET_DECORATOR, null);
    await fastify.register(websocket);
    fastify.get(SOCKET_URL, { websocket: true, security: SOCKET_SECURITY }, createSocketHandler());

    assertRefusedRoute(lone, {}, SOCKET_OUT_OF_REACH);
    assert.throws(
      () => early.get('/socket', { websocket: true, security: SOCKET_SECURITY }, createSocketHandler()),
      { name: 'Error', message: `Route GET /early/socket ${SOCKET_OUT_OF_REACH}` },
    );
    assert.deepEqual([SOCKET_URL, '/early/socket'].flatMap((url) => hasRoutes(fastify, url)), [true, true, false, false]);
  });

  test('the hook checks the rest of security before the socket, as on any route', async (t) => {
    const fastify = await createSocketApp(t);
    const unguarded = Fastify();

    t.after(() => unguarded.close());
    unguarded.addHook('onRoute', createRouteHook(PREFIXES));

    assert.throws(
      () => fastify.route(createSocketRoute({ handler: answerItem, security: { auth: true, rateLimit: true } })),
      { name: 'Error', message: `Route GET ${SOCKET_URL}: ${LIMIT_FORM}` },
    );
    assert.throws(
      () => fastify.route(createSocketRoute({ handler: answerItem, security: 'auth' })),
      { name: 'Error', message: `Route GET ${SOCKET_URL} ${SECURITY_FORM}` },
    );
    assert.throws(
      () => unguarded.route(createSocketRoute({ handler: answerItem })),
      { name: 'Error', message: `Route GET ${SOCKET_URL} ${LIMIT_OUT_OF_REACH}` },
    );
  });

  test('the hook leaves the method to the plugin, which refuses all but GET when the route is declared', async (t) => {
    const fastify = await createSocketApp(t);
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createSocketRoute({ method: 'POST' })));
    assert.doesNotThrow(() => checkRoute(createSocketRoute({ method: 'HEAD' })));
    assert.throws(() => fastify.route(createSocketRoute({ method: 'POST', url: FREE_URL })), { message: GET_ONLY });
    assert.equal(fastify.hasRoute({ method: 'POST', url: FREE_URL }), false);
  });

  test('the hook called without an instance looks for no websocket plugin: it checks the rest of a socket route', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createSocketRoute()));
    assert.doesNotThrow(() => checkRoute(createSocketRoute({ url: FREE_URL, schema: { querystring: AFTER_QUERY } })));
    assert.doesNotThrow(() => checkRoute({ method: 'GET', url: FREE_URL }));
    assert.throws(() => checkRoute(createSocketRoute({ handler: undefined })), { message: `Route GET ${SOCKET_URL} ${RAW_HANDLER}` });
    assert.throws(() => checkRoute(createSocketRoute({ security: { auth: true } })), { message: `Route GET ${SOCKET_URL} ${SOCKET_UNLIMITED}` });
  });
});

describe('assertRouteContract: a socket route', () => {
  test('takes websocket: true without a response schema: what a socket sends defineSocket() filters', () => {
    assert.doesNotThrow(() => assertRouteContract(createSocketRoute()));
    assert.doesNotThrow(() => assertRouteContract(createSocketRoute({ schema: { querystring: AFTER_QUERY } })));
  });

  test('still requires security of a socket route, and a response of a route with any other websocket', () => {
    assert.throws(() => assertRouteContract(createSocketRoute({ security: undefined })), { message: `Route GET ${SOCKET_URL} ${SECURITY_FORM}` });
    [undefined, ...MALFORMED_FLAGS].forEach((websocketFlag) => {
      assert.throws(() => assertRouteContract(createSocketRoute({ websocket: websocketFlag })), NO_RESPONSE, String(websocketFlag));
    });
  });

  test('requires a params schema that declares each parameter of the path of a socket route too', () => {
    const url = `${SOCKET_URL}/:roomId`;
    const params = { type: 'object', properties: { roomId: { type: 'string', maxLength: 36 } } };

    assert.throws(() => assertRouteContract(createSocketRoute({ url })), { message: `Route GET ${url} ${UNDECLARED_ROOM}` });
    assert.throws(() => assertRouteContract(createSocketRoute({ url, schema: { querystring: AFTER_QUERY } })), { message: `Route GET ${url} ${UNDECLARED_ROOM}` });
    assert.doesNotThrow(() => assertRouteContract(createSocketRoute({ url, schema: { params } })));
  });
});

describe('hasTypedData', () => {
  test('tells a response whose "data" is a filter from one whose "data" lets every field out', () => {
    const typed = [
      successEnvelope(ITEM),
      successEnvelope({ type: 'null' }),
      successEnvelope({ type: 'array', items: ITEM }),
      successEnvelope({ type: 'object', properties: { id: { type: 'integer' }, settings: json() } }),
      createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id', 'email'] }).build().response[HTTP_STATUS.OK],
      createSchema(userSchema).response(HTTP_STATUS.OK).build().response[HTTP_STATUS.OK],
    ];
    const untyped = [
      successEnvelope({ type: 'object' }),
      successEnvelope({ type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: true }),
      successEnvelope({ type: 'array' }),
      successEnvelope({ $ref: 'item#' }),
      successEnvelope(json()),
      successEnvelope({}),
      errorEnvelope,
      { type: 'object', properties: { data: ITEM }, anyOf: [{ type: 'object', properties: { id: { type: 'integer' } } }] },
    ];

    assert.deepEqual(typed.map((response) => hasTypedData(response)), typed.map(() => true));
    assert.deepEqual(untyped.map((response) => hasTypedData(response)), untyped.map(() => false));
  });

  test('reads "data" of the JSON media types of a content form, and takes one without JSON as a file that has none', () => {
    assert.equal(hasTypedData(asJsonResponse(successEnvelope(ITEM))), true);
    assert.equal(hasTypedData(asJsonResponse(successEnvelope({ type: 'object' }))), false);
    assert.equal(hasTypedData({ content: { 'application/octet-stream': { schema: { type: 'string' } } } }), true);
    assert.equal(hasTypedData({ content: {} }), false);
  });

  test('finds no "data" in what is no response schema', () => {
    [undefined, null, true, 0, 'schema', [], {}].forEach((response) => {
      assert.equal(hasTypedData(response), false, String(response));
    });
  });
});
