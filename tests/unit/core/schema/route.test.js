import { createRateLimitConfig } from '#config/rate-limit.js';
import { createUploadConfig } from '#config/upload.js';
import {
  dropSchemaMarkers,
  isJsonField,
  readDocumentedSchema,
  rememberSourceSchema,
} from '#core/schema/docs.js';
import { withFileFields } from '#core/schema/files.js';
import {
  assertRouteContract,
  AUTH_DECORATOR,
  CAPTCHA_DECORATOR,
  createRouteHook,
  FILES_DECORATOR,
  IDEMPOTENCY_DECORATOR,
  RATE_LIMIT_DECORATOR,
  SCOPES_DECORATOR,
} from '#core/schema/route.js';
import { FILE_OPTIONS, readFileOptions } from '#core/upload/options.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import { pingSchema } from '#root/src/routes/v1/system/controller.js';
import { buildTestApp, readRequestId } from '#root/tests/helper/app.js';
import { errorEnvelope, listEnvelope, successEnvelope } from '#schemas/common/envelope.js';
import { json, nullable } from '#schemas/common/field.js';
import { idParam } from '#schemas/common/request.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import Fastify from 'fastify';
import fp from 'fastify-plugin';
import symbols from 'fastify/lib/symbols.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const PREFIXES = Object.freeze({ apiPrefix: '/api', healthPrefix: '/health' });
const PUBLIC = Object.freeze({ auth: false });
const GUARDED = Object.freeze({ auth: true });

const NO_SECURITY = /GET \/api\/v1\/items\b.*security/;
const NO_RESPONSE = /GET \/api\/v1\/items\b.*response/;
const NO_TYPED_DATA = /GET \/api\/v1\/items\b.*data/;
const OUT_OF_REACH = 'has security: { auth: true } and is out of reach of the auth plugin, which guards what is declared after it, in scopes opened after it';

const {
  GROUPS_ALL,
  GROUPS_MANAGE,
  GROUPS_READ,
  USERS_ALL,
  USERS_READ,
} = SCOPE;

const SCOPED = Object.freeze({ auth: true, scopes: [GROUPS_READ] });
const SCOPES_OUT_OF_REACH = 'has security.scopes and is out of reach of the guard plugin, which guards what is declared after it, in scopes opened after it';
const SCOPES_WITHOUT_AUTH = 'has security.scopes without auth: true: scopes are those of a signed-in user';
const REQUIREMENT_LIST_MESSAGE = "security.scopes requires a non-empty list of scopes: ['a', 'b'] for one of them, [['a', 'b']] for both";
const SECURITY_FORM_MESSAGE = 'requires security: { auth: true } or, for a public route, security: { auth: false }';

const PREFIXED_AND_FREE_URLS = Object.freeze(['/api/v1/items', '/health/items', '/items']);

const PRESETS = createRateLimitConfig().routes;
const LIMIT = Object.freeze({ max: 10, window: '1m' });
const LIMITED = Object.freeze({ auth: false, rateLimit: LIMIT });
const LIMIT_OUT_OF_REACH = 'has security.rateLimit and is out of reach of the rate-limit plugin, which limits what is declared after it, in scopes opened after it';
const HAND_WRITTEN_LIMIT = 'names config.rateLimit: declare the limit of a route as security.rateLimit';
const LIMIT_FORM_MESSAGE = 'security.rateLimit requires false, or { max, window } with an optional ban, and key or bodyKey';
const LIMIT_COUNT_MESSAGE = 'security.rateLimit requires max, a positive integer or a function (request, key) that gives one, and window, a duration above zero such as "1m"';

const CAPTCHA = Object.freeze({ auth: false, captcha: CAPTCHA_ACTION.PHONE_CODE });
const CAPTCHA_ACTION_MESSAGE = `security.captcha requires an action of src/enums/captcha-action.js: ${Object.values(CAPTCHA_ACTION).join(', ')}`;
const CAPTCHA_METHOD = 'has security.captcha and a method that may be sent again: a token is good for one check, so a captcha guards POST, PUT, PATCH, DELETE';
const CAPTCHA_UNLIMITED = 'has security.captcha and security.rateLimit: false: every check spends the Google quota of the key, which only a limit bounds';
const CAPTCHA_OUT_OF_REACH = 'has security.captcha and is out of reach of the captcha plugin, which guards what is declared after it, in scopes opened after it';
const LIMIT_OPTION_MESSAGE = 'security.rateLimit requires ban to be null or an integer not below zero, and key and bodyKey functions (request) that give the key';

const KEYED = Object.freeze({ auth: true, scopes: [GROUPS_READ], apiKey: true });
const API_KEY_FORM = 'has security.apiKey other than true, the one form it takes';
const API_KEY_WITHOUT_SCOPES = 'has security.apiKey without auth: true and scopes: a key acts by its scopes alone';
const API_KEY_CAPTCHA = 'has security.apiKey and security.captcha: no page sends a key, and none could solve a captcha for it';
const API_KEY_SOCKET = 'has security.apiKey and websocket: true: the hub keeps a socket by its session, which a key has none of';

const PROVIDER_ORIGIN = 'https://appleid.apple.com';
const CROSS_SITE = Object.freeze({ auth: false, crossSiteOrigins: Object.freeze([PROVIDER_ORIGIN]) });
const CROSS_SITE_ORIGINS_FORM = 'has security.crossSiteOrigins other than a list of distinct origins over https, http only on a loopback host, as a browser writes them in Origin';
const CROSS_SITE_ORIGINS_NOT_PUBLIC = 'has security.crossSiteOrigins without auth: false: another site would act for the user of the browser';
const CROSS_SITE_ORIGINS_METHOD = 'has security.crossSiteOrigins and a method the origin check never refuses: it takes POST, PUT, PATCH, DELETE';
const HAND_WRITTEN_ORIGINS = 'names config.crossSiteOrigins: declare the origins of other sites a route takes as security.crossSiteOrigins';

const BODY_KEYED = Object.freeze({ auth: false, rateLimit: Object.freeze({ ...LIMIT, bodyKey: readKey }) });
const KEY_AND_BODY_KEY_MESSAGE = 'security.rateLimit names key and bodyKey: a route is counted once, before its body is read by key, or after it by bodyKey';
const BODY_KEY_GUARDS = 'has security.rateLimit.bodyKey, which counts once the body is read: it takes auth: false, no captcha and no "files", whose checks would come before the count';
const BODY_KEY_METHOD = 'has security.rateLimit.bodyKey and a method that may carry no body: the key is read from the body of POST, PUT, PATCH, DELETE';
const BODY_KEY_LIMIT = 'has security.rateLimit.bodyKey and a bodyLimit above that of the app: a body is read whole before it is counted';

const IDEMPOTENT = Object.freeze({ auth: true, idempotency: true });
const IDEMPOTENCY_FORM = 'has security.idempotency other than true, the one form it takes';
const IDEMPOTENCY_WITHOUT_AUTH = 'has security.idempotency without auth: true: a key and the answer it keeps belong to a signed-in user';
const IDEMPOTENCY_METHOD = 'has security.idempotency and a method that changes nothing: the guard takes POST, PUT, PATCH, DELETE';
const IDEMPOTENCY_FILES = 'has security.idempotency and "files": a form sends its files again with every retry, so a retry never matches';
const IDEMPOTENCY_UNLIMITED = 'has security.idempotency and security.rateLimit: false: every kept answer stays in the main Redis for config.idempotency.ttl, and only a limit bounds how many a user leaves there';
const IDEMPOTENCY_OUT_OF_REACH = 'has security.idempotency and is out of reach of the idempotency plugin, which guards what is declared after it, in scopes opened after it';

// inject() comes from loopback, an internal request the limiter never counts: a proxy that names a client makes it count.
const COUNTED = Object.freeze({ 'x-forwarded-for': '203.0.113.7' });

const VALID_LIMITS = Object.freeze({
  'no limit at all': false,
  'max and window': { max: 10, window: '1m' },
  'a frozen preset of the config': PRESETS.auth,
  'a preset with ban: null': PRESETS.publicRead,
  'a window with a fraction': { max: 1, window: '1.5s' },
  'max as a function': { max: readMax, window: '10m' },
  'ban: 0': { ...LIMIT, ban: 0 },
  'a ban': { ...LIMIT, ban: 30 },
  'a key': { ...LIMIT, key: readKey },
  'every key': {
    max: readMax, window: '1d', ban: 5, key: readKey,
  },
  'ban and key left undefined': { ...LIMIT, ban: undefined, key: undefined },
  'an object without a prototype': Object.assign(Object.create(null), LIMIT),
});

const MALFORMED_LIMITS = Object.freeze([
  ['true', true, LIMIT_FORM_MESSAGE],
  ['null', null, LIMIT_FORM_MESSAGE],
  ['a number', 10, LIMIT_FORM_MESSAGE],
  ['the name of a preset', 'auth', LIMIT_FORM_MESSAGE],
  ['a list', [LIMIT], LIMIT_FORM_MESSAGE],
  ['an object that inherits its limit', Object.create(LIMIT), LIMIT_FORM_MESSAGE],
  ['timeWindow of the plugin', { max: 10, timeWindow: 60000 }, unreadLimitKeyMessage('timeWindow')],
  ['keyGenerator of the plugin', { ...LIMIT, keyGenerator: readKey }, unreadLimitKeyMessage('keyGenerator')],
  ['allowList of the plugin', { ...LIMIT, allowList: [] }, unreadLimitKeyMessage('allowList')],
  ['the preset of reports, whose maxWithKey its controller reads', PRESETS.report, unreadLimitKeyMessage('maxWithKey')],
  ['a misspelt window', { max: 10, windw: '1m' }, unreadLimitKeyMessage('windw')],
  ['an empty object', {}, LIMIT_COUNT_MESSAGE],
  ['no max', { window: '1m' }, LIMIT_COUNT_MESSAGE],
  ['max: 0', { ...LIMIT, max: 0 }, LIMIT_COUNT_MESSAGE],
  ['a negative max', { ...LIMIT, max: -1 }, LIMIT_COUNT_MESSAGE],
  ['a max with a fraction', { ...LIMIT, max: 1.5 }, LIMIT_COUNT_MESSAGE],
  ['a max in a string', { ...LIMIT, max: '10' }, LIMIT_COUNT_MESSAGE],
  ['an endless max', { ...LIMIT, max: Infinity }, LIMIT_COUNT_MESSAGE],
  ['no window', { max: 10 }, LIMIT_COUNT_MESSAGE],
  ['a window in milliseconds', { ...LIMIT, window: 60000 }, LIMIT_COUNT_MESSAGE],
  ['a window without a unit', { ...LIMIT, window: '60' }, LIMIT_COUNT_MESSAGE],
  ['a window in ms', { ...LIMIT, window: '500ms' }, LIMIT_COUNT_MESSAGE],
  ['a window of zero', { ...LIMIT, window: '0s' }, LIMIT_COUNT_MESSAGE],
  ['a negative window', { ...LIMIT, window: '-1m' }, LIMIT_COUNT_MESSAGE],
  ['an empty window', { ...LIMIT, window: '' }, LIMIT_COUNT_MESSAGE],
  ['a negative ban', { ...LIMIT, ban: -1 }, LIMIT_OPTION_MESSAGE],
  ['a ban with a fraction', { ...LIMIT, ban: 1.5 }, LIMIT_OPTION_MESSAGE],
  ['a ban in a string', { ...LIMIT, ban: '30' }, LIMIT_OPTION_MESSAGE],
  ['ban: false', { ...LIMIT, ban: false }, LIMIT_OPTION_MESSAGE],
  ['a key that is a text', { ...LIMIT, key: 'user' }, LIMIT_OPTION_MESSAGE],
  ['key: null', { ...LIMIT, key: null }, LIMIT_OPTION_MESSAGE],
  ['a bodyKey that is a text', { ...LIMIT, bodyKey: 'initData' }, LIMIT_OPTION_MESSAGE],
  ['bodyKey: null', { ...LIMIT, bodyKey: null }, LIMIT_OPTION_MESSAGE],
  ['key and bodyKey', { ...LIMIT, key: readKey, bodyKey: readKey }, KEY_AND_BODY_KEY_MESSAGE],
]);

const ROUTE_HOOK_NAMES = Object.freeze([
  'onRequest',
  'preParsing',
  'preValidation',
  'preHandler',
  'preSerialization',
  'onSend',
  'onResponse',
  'onTimeout',
  'onError',
  'onRequestAbort',
]);
const MARKED_HOOK_NAMES = Object.freeze(['onRequest', 'preParsing', 'onSend']);

// The auth plugin guards auth: true alone: a route with any of these would start open to anyone.
const MALFORMED_SECURITIES = Object.freeze([
  true,
  false,
  null,
  0,
  'auth',
  [],
  [{ auth: true }],
  {},
  { auth: 'true' },
  { auth: 1 },
  { auth: 0 },
  { auth: null },
  { auth: undefined },
  { Auth: true },
  { scopes: [GROUPS_READ] },
  { auth: 'true', scopes: [GROUPS_READ] },
  { auth: 1, scopes: [[GROUPS_READ, USERS_READ]] },
  { auth: 'false', roles: ['admin'] },
]);

// The nested object matters: a schema the serializer merges wrongly filters the row itself and writes what is under it whole.
const ROW = Object.freeze({
  id: 1,
  name: 'Anna',
  passwordHash: 'row-secret',
  owner: Object.freeze({ id: 2, name: 'Olha', passwordHash: 'row-secret' }),
});
const FILTERED_ROW = Object.freeze({ id: 1, name: 'Anna' });
const LEAK = /row-secret/;

const CODE_PATTERN = '^[a-z]+$';
const LONG_CODE = 'A'.repeat(1000);
const TEXT_LIMIT_MESSAGE = 'a request string with a pattern or a format needs a length limit';

// What json() leaves for the API docs once its marker is gone.
const FREE_JSON = Object.freeze({ type: 'object', additionalProperties: true });

function createItem() {
  return { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
}

function createCodeQuery() {
  return {
    type: 'object',
    properties: {
      code: { type: 'string', maxLength: 5, pattern: CODE_PATTERN },
      limit: { type: 'integer' },
    },
  };
}

function createUngatedBody() {
  return { type: 'object', properties: { code: { type: 'string', pattern: CODE_PATTERN } } };
}

function readErrors(response) {
  return response.json().validation.map(({ column, operator, operatorValue }) => ({ column, operator, operatorValue }));
}

function createRoute(overrides = {}) {
  return {
    method: 'GET',
    url: '/api/v1/items',
    schema: { response: { 200: successEnvelope(createItem()) } },
    security: PUBLIC,
    ...overrides,
  };
}

function createResponseRoute(response) {
  return createRoute({ schema: { response } });
}

function createParamsRoute(url, params) {
  return createRoute({ url, schema: { params, response: { 200: successEnvelope(createItem()) } } });
}

function declareParams(...keys) {
  return { type: 'object', properties: Object.fromEntries(keys.map((key) => [key, { type: 'string', maxLength: 36 }])) };
}

function assertDeclared(routes) {
  Object.entries(routes).forEach(([url, params]) => {
    assert.doesNotThrow(() => assertRouteContract(createParamsRoute(url, params)), url);
  });
}

function assertUndeclared(routes) {
  routes.forEach(([url, params, name]) => {
    assert.throws(
      () => assertRouteContract(createParamsRoute(url, params)),
      { name: 'Error', message: `Route GET ${url} ${undeclaredParameterMessage(name)}` },
      `${url} ${inspect(params)}`,
    );
  });
}

function createDataRoute(data) {
  return createResponseRoute({ 200: successEnvelope(data) });
}

function assertAccepted(responses) {
  Object.entries(responses).forEach(([name, response]) => {
    assert.doesNotThrow(() => assertRouteContract(createResponseRoute(response)), name);
  });
}

function assertRefused(responses, reason) {
  Object.entries(responses).forEach(([name, response]) => {
    assert.throws(() => assertRouteContract(createResponseRoute(response)), reason, name);
  });
}

function assertTyped(shapes) {
  Object.entries(shapes).forEach(([name, data]) => {
    assert.doesNotThrow(() => assertRouteContract(createDataRoute(data)), name);
  });
}

function assertUntyped(shapes) {
  Object.entries(shapes).forEach(([name, data]) => {
    assert.throws(() => assertRouteContract(createDataRoute(data)), NO_TYPED_DATA, name);
  });
}

async function createApp(t, overrides) {
  const fastify = await buildTestApp(overrides);

  t.after(() => fastify.close());

  return fastify;
}

function createAppWithoutPlugins(t) {
  const fastify = Fastify();

  t.after(() => fastify.close());
  fastify.addHook('onRoute', createRouteHook(PREFIXES));

  return fastify;
}

function createAppBehindGuards(t) {
  const fastify = createAppWithoutPlugins(t);

  fastify.decorateRequest(AUTH_DECORATOR, null);
  fastify.decorateRequest(SCOPES_DECORATOR, null);

  return fastify;
}

function createAppBehindLimiter(t) {
  const fastify = createAppBehindGuards(t);

  fastify.decorateRequest(RATE_LIMIT_DECORATOR, null);

  return fastify;
}

function unknownScopeMessage(code) {
  return `security.scopes names "${code}", which is no action of the scope catalog in src/enums/scope.js: a typo would leave the route to full access alone`;
}

function unreadKeyMessage(key) {
  return `names security.${key}, which no guard reads: security takes auth, scopes, rateLimit, captcha, idempotency, apiKey, crossSiteOrigins`;
}

function unreadLimitKeyMessage(key) {
  return `security.rateLimit names "${key}", which no limiter reads: it takes max, window, ban, key, bodyKey`;
}

function undeclaredParameterMessage(name) {
  return `has the path parameter "${name}", which the properties of its params schema do not name: declare it, such as by .params() of createSchema(), so that a malformed value is a 404 and never reaches the handler`;
}

function readMax() {
  return 5;
}

function readKey() {
  return 'test-key';
}

function markHooks(events, label) {
  async function onRequest(request) {
    events.push([request.id, label, 'onRequest']);
  }

  async function preParsing(request, reply, payload) {
    events.push([request.id, label, 'preParsing']);

    return payload;
  }

  async function onSend(request, reply, payload) {
    events.push([request.id, label, 'onSend']);

    return payload;
  }

  return { onRequest, preParsing, onSend };
}

// In place, as @fastify/compress and @fastify/rate-limit push theirs: a list two routes share would collect both.
function pushRouteHooks(events) {
  return function pushHooks(routeOptions) {
    const hooks = markHooks(events, `${routeOptions.method} ${routeOptions.url}`);

    MARKED_HOOK_NAMES.forEach((name) => {
      routeOptions[name].push(hooks[name]);
    });
  };
}

function readRun(events, response) {
  const requestId = readRequestId(response);

  return events.filter(([id]) => id === requestId).map(([, label, phase]) => [label, phase]);
}

function listRun(labels) {
  return MARKED_HOOK_NAMES.flatMap((phase) => labels.map((label) => [label, phase]));
}

// A refusal in onRequest ends that phase and skips preParsing; onSend still runs.
function listRefusedRun(author, own) {
  return [[author, 'onRequest'], [author, 'onSend'], [own, 'onSend']];
}

function readRow(request, reply) {
  return reply.ok(ROW);
}

// A route the contract refuses cannot leak anything: null stands for it and counts as filtered.
async function requestRow(t, data) {
  const fastify = await createApp(t);

  try {
    fastify.get('/api/v1/items', { schema: { response: { 200: successEnvelope(data) } }, security: PUBLIC }, readRow);
  } catch {
    return null;
  }

  const response = await fastify.inject('/api/v1/items');

  return response.body;
}

describe('createRouteHook', () => {
  test('requires both prefixes, each with a leading slash and without a trailing one', () => {
    const invalid = [
      undefined,
      {},
      { apiPrefix: '/api' },
      { healthPrefix: '/health' },
      { apiPrefix: '', healthPrefix: '/health' },
      { apiPrefix: '/', healthPrefix: '/health' },
      { apiPrefix: 'api', healthPrefix: '/health' },
      { apiPrefix: '/api/', healthPrefix: '/health' },
      { apiPrefix: '/api', healthPrefix: '' },
      { apiPrefix: '/api', healthPrefix: 'health' },
      { apiPrefix: '/api', healthPrefix: '/health/' },
    ];

    invalid.forEach((prefixes) => {
      assert.throws(() => createRouteHook(prefixes), { name: 'TypeError', message: /createRouteHook/ }, JSON.stringify(prefixes));
    });
  });

  test('returns a hook for valid prefixes', () => {
    assert.equal(typeof createRouteHook(PREFIXES), 'function');
  });

  test('the hook replaces the schema of any route with a guarded copy', () => {
    const schema = freezeDeep({ querystring: { type: 'object', properties: { limit: { type: 'integer' } } } });
    const routeOptions = { method: 'GET', url: '/items', schema };

    createRouteHook(PREFIXES)(routeOptions);

    assert.notEqual(routeOptions.schema, schema);
    assert.equal(Object.isFrozen(routeOptions.schema), false);
    assert.deepEqual(routeOptions.schema, { querystring: { type: 'object', properties: { limit: { type: 'integer', finite: true } } } });
    assert.deepEqual(schema, { querystring: { type: 'object', properties: { limit: { type: 'integer' } } } });
  });

  test('the hook leaves a route without a schema alone', () => {
    const routeOptions = { method: 'GET', url: '/items' };

    createRouteHook(PREFIXES)(routeOptions);

    assert.equal(routeOptions.schema, undefined);
  });

  test('the hook checks the contract under a prefix, on the boundary of a path segment', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const checked = ['/api', '/api/', '/api/v1/items', '/api/v1/items/:id', '/health', '/health/ready'];
    const free = ['/', '/items', '/apiary/x', '/api-docs', '/apis', '/healthz', '/health-check', '/v1/api/items', '/docs/health'];

    checked.forEach((url) => assert.throws(() => checkRoute({ method: 'GET', url }), /security/, url));
    free.forEach((url) => assert.doesNotThrow(() => checkRoute({ method: 'GET', url }), url));
  });

  test('the hook accepts a valid route under a prefix and guards its schema as well', () => {
    const response = { 200: successEnvelope(createItem()) };
    const params = { type: 'object', properties: { id: { type: 'integer' } } };
    const routeOptions = createRoute({ url: '/api/v1/items/:id', schema: { params, response } });

    createRouteHook(PREFIXES)(routeOptions);

    assert.deepEqual(routeOptions.schema.params, { type: 'object', properties: { id: { type: 'integer', finite: true } } });
    assert.equal(routeOptions.schema.response, response);
    assert.deepEqual(params, { type: 'object', properties: { id: { type: 'integer' } } });
  });

  test('the hook uses the prefixes it was created with', () => {
    const checkRoute = createRouteHook({ apiPrefix: '/internal', healthPrefix: '/status' });

    assert.throws(() => checkRoute({ method: 'GET', url: '/internal/items' }), /security/);
    assert.throws(() => checkRoute({ method: 'GET', url: '/status' }), /security/);
    assert.doesNotThrow(() => checkRoute({ method: 'GET', url: '/api/items' }));
    assert.doesNotThrow(() => checkRoute({ method: 'GET', url: '/health' }));
  });

  test('the hook refuses a route with security.auth: true on an instance the auth plugin has not reached, under a prefix or not, and names it with every method', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: GUARDED }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.get('/items', { security: { auth: true, scopes: ['items:read'] } }, readRow),
      { name: 'Error', message: `Route GET /items ${OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: GUARDED, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${OUT_OF_REACH}` },
    );
    assert.deepEqual(['/api/v1/items', '/items'].map((url) => fastify.hasRoute({ method: 'GET', url })), [false, false]);
  });

  test('the hook refuses one beside a plugin that has the name of the auth plugin, and gives requests a user as it does', async (t) => {
    const fastify = createAppWithoutPlugins(t);

    await fastify.register(fp(async (instance) => {
      instance.decorateRequest('user', null);
    }, { name: 'auth' }));

    assert.throws(() => fastify.get('/items', { security: GUARDED }, readRow), { message: `Route GET /items ${OUT_OF_REACH}` });
  });

  test('the hook takes a public route there and one without security outside the prefixes, and one with security.auth: true behind the auth plugin', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();

    fastify.get('/api/v1/public', { schema, security: PUBLIC }, readRow);
    fastify.get('/public', { security: PUBLIC }, readRow);
    fastify.get('/plain', readRow);
    fastify.decorateRequest(AUTH_DECORATOR, null);
    fastify.get('/api/v1/items', { schema, security: GUARDED }, readRow);
    fastify.get('/items', { security: GUARDED }, readRow);

    const urls = ['/api/v1/public', '/public', '/plain', '/api/v1/items', '/items'];

    assert.deepEqual(urls.filter((url) => ['GET', 'HEAD'].every((method) => fastify.hasRoute({ method, url }))), urls);
  });

  test('the hook called without an instance looks for no auth plugin: it checks the rest of the contract', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ security: GUARDED })));
    assert.throws(() => checkRoute(createRoute({ security: GUARDED, schema: undefined })), NO_RESPONSE);
  });

  test('the hook refuses security.scopes without auth: true, under a prefix or not, and names the route: beside auth: false before the requirement and the contract, beside an auth that is no boolean by the form of security', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const publicSecurities = [
      { auth: false, scopes: [GROUPS_READ] },
      { auth: false, scopes: [[GROUPS_READ, USERS_READ]] },
      { auth: false, scopes: ['groups:write'] },
      { auth: false, scopes: [] },
      { auth: false, scopes: null },
    ];
    const formless = [
      { scopes: [GROUPS_READ] },
      { auth: 'true', scopes: [GROUPS_READ] },
      { auth: 1, scopes: [[GROUPS_READ, USERS_READ]] },
    ];

    ['/api/v1/items', '/items'].forEach((url) => {
      publicSecurities.forEach((security) => {
        assert.throws(
          () => checkRoute(createRoute({ url, security, schema: undefined })),
          { name: 'Error', message: `Route GET ${url} ${SCOPES_WITHOUT_AUTH}` },
          `${url} ${JSON.stringify(security)}`,
        );
      });
      formless.forEach((security) => {
        assert.throws(
          () => checkRoute(createRoute({ url, security, schema: undefined })),
          { name: 'Error', message: `Route GET ${url} ${SECURITY_FORM_MESSAGE}` },
          `${url} ${JSON.stringify(security)}`,
        );
      });
    });
  });

  test('the hook refuses a requirement of security.scopes that is not one, under a prefix or not, names the route and keeps what was wrong as the cause', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const malformed = {
      'an empty list': [],
      'an empty term': [GROUPS_READ, []],
      'a term nested deeper': [[[GROUPS_READ]]],
      'a term with a list in it': [[GROUPS_READ, [USERS_READ]]],
      'a code that is a number': [42],
      'a code that is null': [GROUPS_READ, null],
      'a string, not a list': GROUPS_READ,
      'an object': { anyOf: [GROUPS_READ] },
      null: null,
      'a number': 1,
      true: true,
    };
    const unknown = [
      ['an unknown code', ['groups:write'], 'groups:write'],
      ['a code in another case', ['Groups:Read'], 'Groups:Read'],
      ['a code with a space', [`${GROUPS_READ} `], `${GROUPS_READ} `],
      ['an empty code', [''], ''],
      ['a wildcard', [GROUPS_ALL], GROUPS_ALL],
      ['"*"', [SCOPE_ALL], SCOPE_ALL],
      ['an unknown code after a known one', [GROUPS_READ, 'users:write'], 'users:write'],
      ['an unknown code in a term', [[GROUPS_READ, 'users:delete']], 'users:delete'],
      ['a wildcard in a term', [GROUPS_MANAGE, [GROUPS_READ, USERS_ALL]], USERS_ALL],
    ];
    const cases = [
      ...Object.entries(malformed).map(([name, scopes]) => [name, scopes, REQUIREMENT_LIST_MESSAGE]),
      ...unknown.map(([name, scopes, code]) => [name, scopes, unknownScopeMessage(code)]),
    ];

    ['/api/v1/items', '/items'].forEach((url) => {
      cases.forEach(([name, scopes, message]) => {
        assert.throws(() => checkRoute(createRoute({ url, security: { auth: true, scopes } })), (error) => {
          assert.equal(error.name, 'Error', name);
          assert.equal(error.message, `Route GET ${url}: ${message}`, name);
          assert.equal(error.cause.name, 'TypeError', name);

          return true;
        }, `${url} ${name}`);
      });
    });
  });

  test('the hook takes each form of a requirement of catalog actions behind both plugins, under a prefix or not, with its HEAD twin', (t) => {
    const fastify = createAppBehindGuards(t);
    const { schema } = createRoute();
    const requirements = [
      [GROUPS_READ],
      [GROUPS_READ, GROUPS_MANAGE],
      [[GROUPS_READ, USERS_READ]],
      [[GROUPS_READ, USERS_READ], [GROUPS_MANAGE, USERS_READ]],
      [GROUPS_MANAGE, [GROUPS_READ, USERS_READ]],
      [[USERS_READ]],
    ];
    const urls = requirements.flatMap((scopes, index) => {
      fastify.get(`/api/v1/items/${index}`, { schema, security: { auth: true, scopes } }, readRow);
      fastify.get(`/items/${index}`, { security: { auth: true, scopes } }, readRow);

      return [`/api/v1/items/${index}`, `/items/${index}`];
    });

    assert.deepEqual(urls.filter((url) => ['GET', 'HEAD'].every((method) => fastify.hasRoute({ method, url }))), urls);
  });

  test('the hook refuses a route with security.scopes on an instance the guard plugin has not reached, also behind the auth plugin, under a prefix or not, and names it with every method', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();

    fastify.decorateRequest(AUTH_DECORATOR, null);

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: SCOPED }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${SCOPES_OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.get('/items', { security: { auth: true, scopes: [[GROUPS_READ, USERS_READ]] } }, readRow),
      { name: 'Error', message: `Route GET /items ${SCOPES_OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: SCOPED, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${SCOPES_OUT_OF_REACH}` },
    );
    fastify.get('/guarded', { security: GUARDED }, readRow);

    assert.deepEqual(
      ['/api/v1/items', '/items', '/items/:id', '/guarded'].map((url) => ['GET', 'PUT'].some((method) => fastify.hasRoute({ method, url }))),
      [false, false, false, true],
    );
  });

  test('the hook refuses one in a scope opened before the guard plugin however late it is declared, and one beside a plugin that has the name of the guard plugin and decorates as it does', async (t) => {
    const fastify = createAppWithoutPlugins(t);
    let early;

    fastify.decorateRequest(AUTH_DECORATOR, null);
    await fastify.register(async (scope) => {
      early = scope;
    }, { prefix: '/early' });
    await fastify.register(fp(async (instance) => {
      instance.decorate('guard', Object.freeze({}));
      instance.decorateRequest('scopes', null);
    }, { name: 'guard' }));

    assert.throws(() => fastify.get('/items', { security: SCOPED }, readRow), { message: `Route GET /items ${SCOPES_OUT_OF_REACH}` });

    fastify.decorateRequest(SCOPES_DECORATOR, null);
    fastify.get('/items', { security: SCOPED }, readRow);

    assert.throws(() => early.get('/items', { security: SCOPED }, readRow), { message: `Route GET /early/items ${SCOPES_OUT_OF_REACH}` });
    early.get('/guarded', { security: GUARDED }, readRow);
    assert.deepEqual(['/items', '/early/items', '/early/guarded'].map((url) => fastify.hasRoute({ method: 'GET', url })), [true, false, true]);
  });

  test('the hook called without an instance looks for no guard plugin either: it still checks the requirement', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ security: SCOPED })));
    assert.doesNotThrow(() => checkRoute(createRoute({ url: '/items', security: SCOPED, schema: undefined })));
    assert.throws(() => checkRoute(createRoute({ security: { auth: true, scopes: ['groups:write'] } })), { message: `Route GET /api/v1/items: ${unknownScopeMessage('groups:write')}` });
  });

  test('the hook refuses a key of security that no guard reads, a misspelt one or an unknown one, under a prefix or not, right after the form of security and before the rest it checks, and names the route and the key', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const securities = [
      [{ auth: true, scope: [GROUPS_READ] }, 'scope'],
      [{ auth: true, Scopes: [GROUPS_READ] }, 'Scopes'],
      [{ auth: true, roles: ['admin'] }, 'roles'],
      [{ auth: false, featureFlag: { name: 'beta' } }, 'featureFlag'],
      [{ auth: true, scope: undefined }, 'scope'],
      [{ auth: true, scopes: [GROUPS_READ], scope: [GROUPS_MANAGE] }, 'scope'],
      [{ auth: false, scopes: [GROUPS_READ], featureFlag: { name: 'beta' } }, 'featureFlag'],
      [{ auth: false, captcha: 'login', Captcha: CAPTCHA_ACTION.PHONE_CODE }, 'Captcha'],
      [{ auth: true, scopes: ['groups:write'], roles: ['admin'] }, 'roles'],
      [{ auth: false, Auth: true }, 'Auth'],
    ];

    ['/api/v1/items', '/items'].forEach((url) => {
      securities.forEach(([security, key]) => {
        assert.throws(
          () => checkRoute(createRoute({ url, security, schema: undefined })),
          { name: 'Error', message: `Route GET ${url} ${unreadKeyMessage(key)}` },
          `${url} ${key}`,
        );
      });
    });
  });

  test('the hook names a key of security that no guard reads before it looks for the plugins, and with every method of the route', (t) => {
    const fastify = createAppWithoutPlugins(t);

    assert.throws(
      () => fastify.get('/items', { security: { auth: true, scope: [GROUPS_READ] } }, readRow),
      { name: 'Error', message: `Route GET /items ${unreadKeyMessage('scope')}` },
    );
    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: true, Scopes: [GROUPS_MANAGE] }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${unreadKeyMessage('Scopes')}` },
    );
    assert.deepEqual(['/items', '/items/:id'].map((url) => ['GET', 'PUT'].some((method) => fastify.hasRoute({ method, url }))), [false, false]);
  });

  test('the hook refuses security that is not an object with a boolean auth, under a prefix or not, before anything else it checks, and names the route', () => {
    const checkRoute = createRouteHook(PREFIXES);

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      MALFORMED_SECURITIES.forEach((security) => {
        assert.throws(
          () => checkRoute({
            method: 'POST', url, security, schema: { body: createUngatedBody() },
          }),
          { name: 'Error', message: `Route POST ${url} ${SECURITY_FORM_MESSAGE}` },
          `${url} ${inspect(security)}`,
        );
      });
    });
  });

  test('the hook takes a route outside the prefixes that has no security or security: undefined, and still requires security under them', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const { schema } = createRoute();

    ['/items', '/apiary/items', '/healthz'].forEach((url) => {
      assert.doesNotThrow(() => checkRoute({ method: 'GET', url }), url);
      assert.doesNotThrow(() => checkRoute({ method: 'GET', url, security: undefined }), url);
    });
    ['/api/v1/items', '/health/items'].forEach((url) => {
      assert.throws(() => checkRoute({
        method: 'GET', url, schema, security: undefined,
      }), { name: 'Error', message: `Route GET ${url} ${SECURITY_FORM_MESSAGE}` }, url);
    });
  });

  test('the hook names security that is not an object with a boolean auth before it looks for the plugins, with every method of the route, and registers neither the route nor its HEAD twin', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();
    const securities = [true, {}, { auth: 'true' }, { auth: 1 }];
    const urls = securities.flatMap((security, index) => {
      assert.throws(
        () => fastify.get(`/api/v1/items/${index}`, { schema, security }, readRow),
        { name: 'Error', message: `Route GET /api/v1/items/${index} ${SECURITY_FORM_MESSAGE}` },
        inspect(security),
      );
      assert.throws(
        () => fastify.get(`/items/${index}`, { security }, readRow),
        { name: 'Error', message: `Route GET /items/${index} ${SECURITY_FORM_MESSAGE}` },
        inspect(security),
      );

      return [`/api/v1/items/${index}`, `/items/${index}`];
    });

    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: 'true', scopes: [GROUPS_MANAGE] }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${SECURITY_FORM_MESSAGE}` },
    );
    fastify.get('/plain', readRow);

    assert.deepEqual([...urls, '/items/:id'].filter((url) => ['GET', 'HEAD', 'PUT', 'PATCH'].some((method) => fastify.hasRoute({ method, url }))), []);
    assert.deepEqual(['GET', 'HEAD'].map((method) => fastify.hasRoute({ method, url: '/plain' })), [true, true]);
  });

  test('the hook takes security of auth alone and of auth with scopes, frozen or not, under a prefix or not, behind both plugins', (t) => {
    const fastify = createAppBehindGuards(t);
    const { schema } = createRoute();
    const securities = [PUBLIC, GUARDED, SCOPED, { auth: false }, { auth: true, scopes: [[GROUPS_READ, USERS_READ]] }];
    const urls = securities.flatMap((security, index) => {
      fastify.get(`/api/v1/items/${index}`, { schema, security }, readRow);
      fastify.get(`/items/${index}`, { security }, readRow);

      return [`/api/v1/items/${index}`, `/items/${index}`];
    });

    assert.deepEqual(urls.filter((url) => fastify.hasRoute({ method: 'GET', url })), urls);
  });

  test('the hook gates the expensive keywords of a request and guards the gated copy', () => {
    const schema = freezeDeep({ querystring: createCodeQuery() });
    const routeOptions = { method: 'GET', url: '/items', schema };

    createRouteHook(PREFIXES)(routeOptions);

    assert.deepEqual(routeOptions.schema, {
      querystring: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            maxLength: 5,
            allOf: [{ if: { maxLength: 5 }, then: { maxLength: 5, pattern: CODE_PATTERN }, finite: true }],
            finite: true,
          },
          limit: { type: 'integer', finite: true },
        },
      },
    });
    assert.deepEqual(schema, { querystring: createCodeQuery() });
  });

  test('the hook names the route, the part and the pointer when the gate refuses a schema, under a prefix or not', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const body = createUngatedBody();
    const routeOptions = { method: 'POST', url: '/items', schema: { body } };
    const ids = { type: 'array', uniqueItems: true, items: { type: 'integer' } };

    assert.throws(() => checkRoute(routeOptions), (error) => {
      assert.equal(error.name, 'Error');
      assert.equal(error.message, `Route POST /items: "body" #/properties/code has "pattern" without "maxLength": ${TEXT_LIMIT_MESSAGE}`);
      assert.equal(error.cause.name, 'TypeError');

      return true;
    });
    assert.equal(routeOptions.schema.body, body);
    assert.throws(
      () => checkRoute(createRoute({ method: ['GET', 'POST'], schema: { querystring: { type: 'object', properties: { ids } } } })),
      {
        message: 'Route GET,POST /api/v1/items: "querystring" #/properties/ids has "uniqueItems" without "maxItems": '
          + 'a request array compared item by item needs a limit',
      },
    );
  });

  test('refuses a header named in upper case wherever a headers schema names one, with the pointer', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const cases = [
      [{ type: 'object', properties: { 'X-Page': { type: 'integer' } } }, '#', 'X-Page'],
      [{ type: 'object', required: ['X-Page'] }, '#', 'X-Page'],
      [{ type: 'object', dependencies: { 'X-Page': ['x-size'] } }, '#', 'X-Page'],
      [{ type: 'object', dependencies: { 'x-page': ['X-Size'] } }, '#', 'X-Size'],
      [{ type: 'object', anyOf: [{ required: ['X-Api-Key'] }, { required: ['authorization'] }] }, '#/anyOf/0', 'X-Api-Key'],
      [{ type: 'object', propertyNames: { not: { enum: ['X-Forwarded-Host'] } } }, '#/propertyNames/not', 'X-Forwarded-Host'],
      [{ type: 'object', propertyNames: { const: 'X-Only' } }, '#/propertyNames', 'X-Only'],
    ];

    cases.forEach(([headers, pointer, name]) => {
      assert.throws(
        () => checkRoute(createRoute({ schema: { headers } })),
        { message: `Route GET /api/v1/items: "headers" ${pointer} names the header "${name}": write it in lower case, "${name.toLowerCase()}", as Node gives it` },
        name,
      );
    });
  });

  test('takes header names in lower case, and a field named "propertyNames" in a body is not a header', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const headers = {
      type: 'object',
      required: ['x-page'],
      properties: { 'x-page': { type: 'integer' } },
      dependencies: { 'x-page': ['x-size'] },
      propertyNames: { not: { enum: ['x-forwarded-host'] } },
    };
    const body = { type: 'object', properties: { propertyNames: { type: 'string', enum: ['Upper'] } } };

    assert.doesNotThrow(() => checkRoute(createRoute({ schema: { ...createRoute().schema, headers, body } })));
  });

  test('refuses a media type of a body in the content form that Fastify would never match: upper case or parameters', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const schema = { type: 'object', properties: { name: { type: 'string', maxLength: 10 } } };

    ['Application/JSON', 'application/json; charset=utf-8', 'multipart/form-data; boundary=x'].forEach((mediaType) => {
      assert.throws(
        () => checkRoute(createRoute({ method: 'POST', schema: { body: { content: { [mediaType]: { schema } } } } })),
        { message: `Route POST /api/v1/items: "body" names the media type "${mediaType}": write it as Fastify matches it, in lower case and without parameters` },
        mediaType,
      );
    });
  });
});

describe('createRouteHook: security.rateLimit', () => {
  test('the hook takes security.rateLimit of false or of a limit, a frozen preset among them, beside auth and scopes, under a prefix or not, with its HEAD twin, behind the three plugins', (t) => {
    const fastify = createAppBehindLimiter(t);
    const { schema } = createRoute();
    const urls = Object.values(VALID_LIMITS).flatMap((rateLimit, index) => {
      fastify.get(`/api/v1/items/${index}`, { schema, security: { auth: false, rateLimit } }, readRow);
      fastify.get(`/items/${index}`, { security: { auth: true, scopes: [GROUPS_READ], rateLimit } }, readRow);

      return [`/api/v1/items/${index}`, `/items/${index}`];
    });

    assert.deepEqual(urls.filter((url) => ['GET', 'HEAD'].every((method) => fastify.hasRoute({ method, url }))), urls);
  });

  test('the hook refuses security.rateLimit of any other form, under a prefix or not, names the route with every method, keeps the TypeError of the form as the cause, and registers neither the route nor its HEAD twin', (t) => {
    const fastify = createAppBehindLimiter(t);
    const { schema } = createRoute();
    const urls = MALFORMED_LIMITS.flatMap(([name, rateLimit, message], index) => {
      const routes = [[`/api/v1/items/${index}`, { schema }], [`/items/${index}`, {}]];

      routes.forEach(([url, options]) => {
        assert.throws(() => fastify.get(url, { ...options, security: { auth: false, rateLimit } }, readRow), (error) => {
          assert.equal(error.name, 'Error', name);
          assert.equal(error.message, `Route GET ${url}: ${message}`, name);
          assert.equal(error.cause.name, 'TypeError', name);
          assert.equal(error.cause.message, message, name);

          return true;
        }, `${url} ${name}`);
      });

      return routes.map(([url]) => url);
    });

    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: false, rateLimit: { ...LIMIT, max: 0 } }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id: ${LIMIT_COUNT_MESSAGE}` },
    );
    assert.deepEqual([...urls, '/items/:id'].filter((url) => ['GET', 'HEAD', 'PUT', 'PATCH'].some((method) => fastify.hasRoute({ method, url }))), []);
  });

  test('the hook called without an instance looks for no rate-limit plugin: it still checks the form of security.rateLimit', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ security: LIMITED })));
    assert.doesNotThrow(() => checkRoute(createRoute({ url: '/items', security: { auth: false, rateLimit: false }, schema: undefined })));
    assert.throws(
      () => checkRoute(createRoute({ security: { auth: false, rateLimit: { ...LIMIT, ban: -1 } } })),
      { name: 'Error', message: `Route GET /api/v1/items: ${LIMIT_OPTION_MESSAGE}` },
    );
  });

  test('the hook refuses config.rateLimit written by hand on every route, whatever its security and security.rateLimit, under a prefix or not, a route without security outside the prefixes too', (t) => {
    const fastify = createAppBehindLimiter(t);
    const { schema } = createRoute();
    const securities = [
      PUBLIC,
      GUARDED,
      { auth: false, rateLimit: false },
      LIMITED,
      { auth: true, scopes: [GROUPS_READ], rateLimit: LIMIT },
      { auth: false, rateLimit: { ...LIMIT, max: 0 } },
    ];
    const configs = [
      { rateLimit: { max: 1, timeWindow: 60000 } },
      { rateLimit: false },
      { rateLimit: null },
      { isPressureExempt: true, rateLimit: LIMIT },
    ];
    const cases = securities.flatMap((security) => configs.map((config) => ({ security, config })));
    const urls = cases.flatMap(({ security, config }, index) => [`/api/v1/items/${index}`, `/items/${index}`].map((url) => {
      assert.throws(
        () => fastify.get(url, { schema, security, config }, readRow),
        { name: 'Error', message: `Route GET ${url} ${HAND_WRITTEN_LIMIT}` },
        `${url} ${inspect(security)} ${inspect(config)}`,
      );

      return url;
    }));

    const plainUrls = ['/plain', '/api/v1/plain'];

    [{ max: 1, timeWindow: 60000 }, false].forEach((rateLimit) => {
      plainUrls.forEach((url) => {
        assert.throws(
          () => fastify.get(url, { schema, config: { rateLimit } }, readRow),
          { name: 'Error', message: `Route GET ${url} ${HAND_WRITTEN_LIMIT}` },
          `${url} ${inspect(rateLimit)}`,
        );
      });
    });
    assert.deepEqual([...urls, ...plainUrls].filter((url) => fastify.hasRoute({ method: 'GET', url })), []);
  });

  test('the hook refuses a route with security.rateLimit, false among them, on an instance the rate-limit plugin has not reached, also behind the auth plugin and the guard, under a prefix or not, and names it with every method', (t) => {
    const fastify = createAppBehindGuards(t);
    const { schema } = createRoute();

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: LIMITED }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${LIMIT_OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.get('/items', { security: { auth: true, scopes: [GROUPS_READ], rateLimit: LIMIT } }, readRow),
      { name: 'Error', message: `Route GET /items ${LIMIT_OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: false, rateLimit: false }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${LIMIT_OUT_OF_REACH}` },
    );
    fastify.get('/scoped', { security: SCOPED }, readRow);

    assert.deepEqual(
      ['/api/v1/items', '/items', '/items/:id', '/scoped'].map((url) => ['GET', 'PUT'].some((method) => fastify.hasRoute({ method, url }))),
      [false, false, false, true],
    );
  });

  test('the hook refuses one in a scope opened before the rate-limit plugin however late it is declared, and one beside a plugin that has the name of the rate-limit plugin and decorates as @fastify/rate-limit does', async (t) => {
    const fastify = createAppBehindGuards(t);
    let early;

    await fastify.register(async (scope) => {
      early = scope;
    }, { prefix: '/early' });
    await fastify.register(fp(async (instance) => {
      instance.decorate('rateLimit', readRow);
      instance.decorate('createRateLimit', readRow);
      instance.decorateRequest(Symbol('fastify.request.rateLimitRan'), false);
    }, { name: 'rate-limit' }));

    assert.throws(() => fastify.get('/items', { security: LIMITED }, readRow), { message: `Route GET /items ${LIMIT_OUT_OF_REACH}` });

    fastify.decorateRequest(RATE_LIMIT_DECORATOR, null);
    fastify.get('/items', { security: LIMITED }, readRow);

    assert.throws(() => early.get('/items', { security: LIMITED }, readRow), { message: `Route GET /early/items ${LIMIT_OUT_OF_REACH}` });
    early.get('/open', { security: PUBLIC }, readRow);
    assert.deepEqual(['/items', '/early/items', '/early/open'].map((url) => fastify.hasRoute({ method: 'GET', url })), [true, false, true]);
  });
});

describe('createRouteHook: security.rateLimit.bodyKey', () => {
  const WRITES = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);
  const FILES = freezeDeep({ fields: { avatar: { maxSize: '5MB', mime: ['image/png'], image: 'avatar' } } });

  function listMethods(method) {
    return [method].flat();
  }

  function routeBodyKeyed(fastify, url, overrides = {}) {
    const { schema } = createRoute();

    return fastify.route({
      method: 'POST',
      url,
      ...(url.startsWith(PREFIXES.apiPrefix) && { schema }),
      security: BODY_KEYED,
      handler: readRow,
      ...overrides,
    });
  }

  test('the hook takes a bodyKey on a public route of each method that writes and of several, beside max as a function, a ban and a preset, with no bodyLimit or one up to that of the app, under a prefix or not, behind the limiter', (t) => {
    const fastify = createAppBehindLimiter(t);
    const appLimit = fastify.initialConfig.bodyLimit;
    const variants = [
      ...WRITES.map((method) => ({ method })),
      { method: [...WRITES] },
      { bodyLimit: appLimit },
      { bodyLimit: 1 },
      { security: { auth: false, rateLimit: { ...PRESETS.auth, bodyKey: readKey } } },
      {
        security: {
          auth: false,
          rateLimit: {
            max: readMax, window: '1d', ban: 5, bodyKey: readKey,
          },
        },
      },
    ];
    const routes = variants.flatMap((overrides, index) => [`/api/v1/items/${index}`, `/items/${index}`].map((url) => {
      routeBodyKeyed(fastify, url, overrides);

      return [url, listMethods(overrides.method ?? 'POST')];
    }));

    assert.deepEqual(
      routes.filter(([url, methods]) => methods.every((method) => fastify.hasRoute({ method, url }))),
      routes,
    );
  });

  test('the hook refuses a bodyKey on a route behind auth, with a captcha or with "files", under a prefix or not, names the route with every method, and registers none of them', (t) => {
    const fastify = createAppBehindLimiter(t);
    const refusals = [
      { security: { ...BODY_KEYED, auth: true } },
      { security: { ...BODY_KEYED, auth: true, scopes: [GROUPS_READ] } },
      { security: { ...BODY_KEYED, captcha: CAPTCHA_ACTION.PHONE_CODE } },
      { files: FILES },
      { method: ['PUT', 'PATCH'], files: FILES },
    ];
    const routes = refusals.flatMap((overrides, index) => [`/api/v1/items/${index}`, `/items/${index}`].map((url) => {
      const methods = listMethods(overrides.method ?? 'POST');

      assert.throws(
        () => routeBodyKeyed(fastify, url, overrides),
        { name: 'Error', message: `Route ${methods.join(',')} ${url} ${BODY_KEY_GUARDS}` },
        `${url} ${inspect(overrides)}`,
      );

      return [url, methods];
    }));

    assert.deepEqual(routes.filter(([url, methods]) => methods.some((method) => fastify.hasRoute({ method, url }))), []);
  });

  test('the hook refuses a bodyKey on a method that may carry no body, alone or among those that write, names the route with every method, and registers neither a GET nor its HEAD twin', (t) => {
    const fastify = createAppBehindLimiter(t);
    const methods = ['GET', 'HEAD', 'OPTIONS', ['GET', 'POST'], ['POST', 'GET'], ['PUT', 'PATCH', 'OPTIONS']];
    const urls = methods.flatMap((method, index) => [`/api/v1/items/${index}`, `/items/${index}`].map((url) => {
      assert.throws(
        () => routeBodyKeyed(fastify, url, { method }),
        { name: 'Error', message: `Route ${listMethods(method).join(',')} ${url} ${BODY_KEY_METHOD}` },
        `${url} ${inspect(method)}`,
      );

      return url;
    }));

    assert.deepEqual(urls.filter((url) => ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS'].some((method) => fastify.hasRoute({ method, url }))), []);
  });

  test('the hook refuses a bodyKey on a route whose bodyLimit is above that of the app, whatever its methods, and leaves that bodyLimit to a route counted before its body', (t) => {
    const fastify = createAppBehindLimiter(t);
    const bodyLimit = fastify.initialConfig.bodyLimit + 1;

    assert.throws(
      () => routeBodyKeyed(fastify, '/api/v1/items', { bodyLimit }),
      { name: 'Error', message: `Route POST /api/v1/items ${BODY_KEY_LIMIT}` },
    );
    assert.throws(
      () => routeBodyKeyed(fastify, '/items/:id', { method: ['PUT', 'PATCH'], bodyLimit }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${BODY_KEY_LIMIT}` },
    );
    fastify.post('/items/keyed', { security: { auth: false, rateLimit: { ...LIMIT, key: readKey } }, bodyLimit }, readRow);
    fastify.post('/items/limited', { security: LIMITED, bodyLimit }, readRow);

    assert.deepEqual(
      ['/api/v1/items', '/items/:id', '/items/keyed', '/items/limited'].map((url) => ['POST', 'PUT'].some((method) => fastify.hasRoute({ method, url }))),
      [false, false, true, true],
    );
  });

  test('the hook refuses key beside bodyKey in the check of the form, keeps the TypeError as the cause, and looks at nothing else first', (t) => {
    const fastify = createAppBehindLimiter(t);
    const rateLimit = { ...LIMIT, key: readKey, bodyKey: readKey };
    const routes = [
      ['/api/v1/items', { security: { auth: false, rateLimit } }],
      ['/items', { method: 'GET', security: { auth: true, captcha: CAPTCHA_ACTION.PHONE_CODE, rateLimit }, files: FILES }],
    ];

    routes.forEach(([url, overrides]) => {
      assert.throws(() => routeBodyKeyed(fastify, url, overrides), (error) => {
        assert.equal(error.name, 'Error', url);
        assert.equal(error.message, `Route ${overrides.method ?? 'POST'} ${url}: ${KEY_AND_BODY_KEY_MESSAGE}`, url);
        assert.equal(error.cause.name, 'TypeError', url);
        assert.equal(error.cause.message, KEY_AND_BODY_KEY_MESSAGE, url);

        return true;
      }, url);
    });
  });

  test('the hook called without an instance looks for no limiter and no bodyLimit of an app: it still checks auth, the captcha, the files and the method', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ method: 'POST', security: BODY_KEYED, bodyLimit: Number.MAX_SAFE_INTEGER })));
    [
      { security: { ...BODY_KEYED, auth: true } },
      { security: { ...BODY_KEYED, captcha: CAPTCHA_ACTION.PHONE_CODE } },
      { security: BODY_KEYED, files: FILES },
    ].forEach((options) => assert.throws(
      () => checkRoute(createRoute({ method: 'POST', ...options })),
      { name: 'Error', message: `Route POST /api/v1/items ${BODY_KEY_GUARDS}` },
    ));
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', url: '/items', security: BODY_KEYED })),
      { name: 'Error', message: `Route GET /items ${BODY_KEY_METHOD}` },
    );
  });
});

describe('createRouteHook: security.captcha', () => {
  const WRITES = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);

  test('the hook takes an action of the catalog on every method that writes, public or behind auth and scopes, with the limit of the tier or of the route', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const securities = [
      CAPTCHA,
      { ...CAPTCHA, rateLimit: LIMIT },
      { auth: true, captcha: CAPTCHA_ACTION.PHONE_CODE },
      {
        auth: true, scopes: [GROUPS_READ], rateLimit: LIMIT, captcha: CAPTCHA_ACTION.PHONE_CODE,
      },
      { ...CAPTCHA, captcha: undefined },
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      WRITES.forEach((method) => {
        securities.forEach((security) => {
          assert.doesNotThrow(() => checkRoute(createRoute({ method, url, security })), `${method} ${url} ${inspect(security)}`);
        });
      });
    });
    assert.doesNotThrow(() => checkRoute(createRoute({ method: WRITES, security: CAPTCHA })));
  });

  test('the hook refuses an action off the catalog, in another case or alphabet too, and names the route', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const actions = ['login', 'PHONE_CODE', 'Phone_Code', 'phone-code', ' phone_code', '', null, true, 1, ['phone_code'], { action: 'phone_code' }];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      actions.forEach((captcha) => {
        assert.throws(
          () => checkRoute(createRoute({ method: 'POST', url, security: { auth: false, captcha } })),
          { name: 'Error', message: `Route POST ${url}: ${CAPTCHA_ACTION_MESSAGE}` },
          `${url} ${inspect(captcha)}`,
        );
      });
    });
  });

  test('the hook refuses a captcha on a method a browser or a proxy may send again, alone or among writes, and names every method', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const methods = ['GET', 'HEAD', 'OPTIONS', ['GET', 'POST'], ['POST', 'HEAD'], ['PUT', 'PATCH', 'OPTIONS']];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      methods.forEach((method) => {
        assert.throws(
          () => checkRoute(createRoute({ method, url, security: CAPTCHA })),
          { name: 'Error', message: `Route ${[method].flat().join(',')} ${url} ${CAPTCHA_METHOD}` },
          `${url} ${inspect(method)}`,
        );
      });
    });
  });

  test('the hook refuses a captcha on a route the limiter leaves out, after the action and the method', () => {
    const checkRoute = createRouteHook(PREFIXES);

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      assert.throws(
        () => checkRoute(createRoute({ method: 'POST', url, security: { ...CAPTCHA, rateLimit: false } })),
        { name: 'Error', message: `Route POST ${url} ${CAPTCHA_UNLIMITED}` },
        url,
      );
    });
    assert.throws(
      () => checkRoute(createRoute({ method: 'POST', security: { auth: false, rateLimit: false, captcha: 'login' } })),
      { name: 'Error', message: `Route POST /api/v1/items: ${CAPTCHA_ACTION_MESSAGE}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { ...CAPTCHA, rateLimit: false } })),
      { name: 'Error', message: `Route GET /api/v1/items ${CAPTCHA_METHOD}` },
    );
  });

  test('the hook checks the key of an unread name and the form of the limit before the captcha', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { auth: false, captcha: 'login', featureFlag: true } })),
      { name: 'Error', message: `Route GET /api/v1/items ${unreadKeyMessage('featureFlag')}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { auth: false, rateLimit: { max: 1 }, captcha: 'login' } })),
      { name: 'Error', message: `Route GET /api/v1/items: ${LIMIT_COUNT_MESSAGE}` },
    );
  });

  test('the hook refuses a captcha on an instance the captcha plugin has not reached, behind the limiter, auth and the guard too, and names it with every method; a route without one passes', (t) => {
    const fastify = createAppBehindLimiter(t);
    const { schema } = createRoute();

    assert.throws(
      () => fastify.post('/api/v1/items', { schema, security: CAPTCHA }, readRow),
      { name: 'Error', message: `Route POST /api/v1/items ${CAPTCHA_OUT_OF_REACH}` },
    );
    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: true, scopes: [GROUPS_READ], captcha: CAPTCHA_ACTION.PHONE_CODE }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${CAPTCHA_OUT_OF_REACH}` },
    );
    fastify.post('/limited', { security: LIMITED }, readRow);

    assert.deepEqual(
      ['/api/v1/items', '/items/:id', '/limited'].map((url) => ['POST', 'PUT'].some((method) => fastify.hasRoute({ method, url }))),
      [false, false, true],
    );
  });

  test('the hook refuses one in a scope opened before the captcha plugin however late it is declared, and takes it after', async (t) => {
    const fastify = createAppBehindLimiter(t);
    let early;

    await fastify.register(async (scope) => {
      early = scope;
    }, { prefix: '/early' });

    fastify.decorateRequest(CAPTCHA_DECORATOR, null);
    fastify.post('/items', { security: CAPTCHA }, readRow);

    assert.throws(() => early.post('/items', { security: CAPTCHA }, readRow), { message: `Route POST /early/items ${CAPTCHA_OUT_OF_REACH}` });
    early.post('/open', { security: PUBLIC }, readRow);
    assert.deepEqual(['/items', '/early/items', '/early/open'].map((url) => fastify.hasRoute({ method: 'POST', url })), [true, false, true]);
  });

  test('the hook called without an instance looks for no captcha plugin: it still checks the action, the method and the limit', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ method: 'POST', security: CAPTCHA })));
    assert.throws(
      () => checkRoute(createRoute({
        method: 'POST', url: '/items', security: { auth: false, captcha: 'login' }, schema: undefined,
      })),
      { name: 'Error', message: `Route POST /items: ${CAPTCHA_ACTION_MESSAGE}` },
    );
  });
});

describe('createRouteHook: security.idempotency', () => {
  const WRITES = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);
  const FILES = freezeDeep({ fields: { avatar: { maxSize: '5MB', mime: ['image/png'], image: 'avatar' } } });

  test('the hook takes true on every method that writes, behind auth, with scopes, a limit and a captcha beside it', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const securities = [
      IDEMPOTENT,
      { ...IDEMPOTENT, scopes: [GROUPS_READ] },
      { ...IDEMPOTENT, rateLimit: LIMIT, captcha: CAPTCHA_ACTION.PHONE_CODE },
      { ...IDEMPOTENT, idempotency: undefined },
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      WRITES.forEach((method) => {
        securities.forEach((security) => {
          assert.doesNotThrow(() => checkRoute(createRoute({ method, url, security })), `${method} ${url} ${inspect(security)}`);
        });
      });
    });
    assert.doesNotThrow(() => checkRoute(createRoute({ method: WRITES, security: IDEMPOTENT })));
  });

  test('the hook refuses any form but true, without auth: true, on a method that changes nothing, beside "files" and outside the limiter, and names the route with every method', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const refusals = [
      ...[false, 'true', 1, {}, { ttl: '1d' }, null].map((idempotency) => [{ security: { ...IDEMPOTENT, idempotency } }, ` ${IDEMPOTENCY_FORM}`]),
      [{ security: { auth: false, idempotency: true } }, ` ${IDEMPOTENCY_WITHOUT_AUTH}`],
      ...['GET', 'HEAD', 'OPTIONS', ['GET', 'POST'], ['POST', 'HEAD']].map((method) => [{ method }, ` ${IDEMPOTENCY_METHOD}`]),
      [{ files: FILES }, ` ${IDEMPOTENCY_FILES}`],
      [{ security: { ...IDEMPOTENT, rateLimit: false } }, ` ${IDEMPOTENCY_UNLIMITED}`],
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      refusals.forEach(([overrides, reason]) => {
        const route = createRoute({
          method: 'POST', url, security: IDEMPOTENT, ...overrides,
        });

        assert.throws(
          () => checkRoute(route),
          { name: 'Error', message: `Route ${[route.method].flat().join(',')} ${url}${reason}` },
          `${url} ${inspect(overrides)}`,
        );
      });
    });
  });

  test('the hook checks the captcha first, and the form of idempotency before auth, the method and the files', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { ...IDEMPOTENT, captcha: 'login' } })),
      { name: 'Error', message: `Route GET /api/v1/items: ${CAPTCHA_ACTION_MESSAGE}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', files: FILES, security: { auth: false, idempotency: 'yes' } })),
      { name: 'Error', message: `Route GET /api/v1/items ${IDEMPOTENCY_FORM}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', files: FILES, security: { auth: false, idempotency: true } })),
      { name: 'Error', message: `Route GET /api/v1/items ${IDEMPOTENCY_WITHOUT_AUTH}` },
    );
  });

  test('the hook refuses idempotency on an instance its plugin has not reached, behind the limiter, auth and the guard too, and takes it once the plugin is there', (t) => {
    const fastify = createAppBehindLimiter(t);
    const { schema } = createRoute();

    assert.throws(
      () => fastify.post('/api/v1/items', { schema, security: IDEMPOTENT }, readRow),
      { name: 'Error', message: `Route POST /api/v1/items ${IDEMPOTENCY_OUT_OF_REACH}` },
    );
    fastify.decorateRequest(IDEMPOTENCY_DECORATOR, null);
    fastify.post('/api/v1/items', { schema, security: IDEMPOTENT }, readRow);

    assert.equal(fastify.hasRoute({ method: 'POST', url: '/api/v1/items' }), true);
  });

  test('the hook called without an instance looks for no idempotency plugin: it still checks the form, auth, the method and the files', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.doesNotThrow(() => checkRoute(createRoute({ method: 'POST', security: IDEMPOTENT })));
    assert.throws(() => checkRoute(createRoute({ method: 'POST', security: { auth: false, idempotency: true } })), { message: `Route POST /api/v1/items ${IDEMPOTENCY_WITHOUT_AUTH}` });
  });
});

describe('createRouteHook: security.apiKey', () => {
  const METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

  test('the hook takes true behind auth with scopes on any method, a limit and idempotency beside it', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const securities = [
      KEYED,
      { ...KEYED, scopes: [[GROUPS_READ, USERS_READ], GROUPS_MANAGE] },
      { ...KEYED, rateLimit: LIMIT },
      { ...KEYED, apiKey: undefined },
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      METHODS.forEach((method) => {
        securities.forEach((security) => {
          assert.doesNotThrow(() => checkRoute(createRoute({ method, url, security })), `${method} ${url} ${inspect(security)}`);
        });
      });
    });
    assert.doesNotThrow(() => checkRoute(createRoute({ method: 'POST', security: { ...KEYED, idempotency: true } })));
  });

  test('the hook refuses any form but true, a route without auth: true or without scopes, one with a captcha and a socket, and names the route', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const refusals = [
      ...[false, 'true', 1, {}, null].map((apiKey) => [{ security: { ...KEYED, apiKey } }, ` ${API_KEY_FORM}`]),
      [{ security: { auth: true, apiKey: true } }, ` ${API_KEY_WITHOUT_SCOPES}`],
      [{ security: { auth: false, scopes: [GROUPS_READ], apiKey: true } }, ` ${API_KEY_WITHOUT_SCOPES}`],
      [{ method: 'POST', security: { ...KEYED, captcha: CAPTCHA_ACTION.PHONE_CODE } }, ` ${API_KEY_CAPTCHA}`],
      [{ websocket: true, security: { ...KEYED, rateLimit: LIMIT } }, ` ${API_KEY_SOCKET}`],
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      refusals.forEach(([overrides, reason]) => {
        const route = createRoute({ url, ...overrides });

        assert.throws(
          () => checkRoute(route),
          { name: 'Error', message: `Route ${route.method} ${url}${reason}` },
          `${url} ${inspect(overrides)}`,
        );
      });
    });
  });

  test('the hook checks the form of the key before auth and the scopes, and before a socket route is looked at', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.throws(
      () => checkRoute(createRoute({ websocket: true, security: { auth: false, apiKey: 'yes' } })),
      { name: 'Error', message: `Route GET /api/v1/items ${API_KEY_FORM}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ websocket: true, security: { auth: false, scopes: [GROUPS_READ], apiKey: true } })),
      { name: 'Error', message: `Route GET /api/v1/items ${API_KEY_WITHOUT_SCOPES}` },
    );
  });

  test('the hook refuses a route that takes a key out of reach of the auth plugin, as it refuses any guarded route there', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: KEYED }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${OUT_OF_REACH}` },
    );
  });
});

describe('createRouteHook: security.crossSiteOrigins', () => {
  const WRITES = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE']);

  test('the hook takes a list of distinct origins as a browser writes them in Origin, over https or over plain http on a loopback host, frozen or not, on a public route of every method that writes and of several, with a limit beside it, under a prefix or not', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const securities = [
      CROSS_SITE,
      { auth: false, crossSiteOrigins: [PROVIDER_ORIGIN, 'https://id.provider.test:8443'] },
      { auth: false, crossSiteOrigins: ['http://localhost:5173', 'http://127.0.0.1:4000', 'http://[::1]:8080'] },
      { ...CROSS_SITE, rateLimit: PRESETS.auth },
      { ...CROSS_SITE, crossSiteOrigins: undefined },
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      WRITES.forEach((method) => {
        securities.forEach((security) => {
          assert.doesNotThrow(() => checkRoute(createRoute({ method, url, security })), `${method} ${url} ${inspect(security)}`);
        });
      });
    });
    assert.doesNotThrow(() => checkRoute(createRoute({ method: WRITES, security: CROSS_SITE })));
  });

  test('the hook refuses security.crossSiteOrigins that is no list of distinct origins as a browser writes them, over https or over plain http on a loopback host, under a prefix or not, names the route with every method, and registers none of them', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();
    const malformed = {
      'an origin outside a list': PROVIDER_ORIGIN,
      'an empty list': [],
      'an origin given twice': [PROVIDER_ORIGIN, PROVIDER_ORIGIN],
      'an origin with a path': [`${PROVIDER_ORIGIN}/auth/authorize`],
      'an origin with a closing slash': [`${PROVIDER_ORIGIN}/`],
      'plain http off a loopback host': ['http://appleid.apple.com'],
      'plain http on a private address': ['http://10.0.0.5:8080'],
      'the default port written out': [`${PROVIDER_ORIGIN}:443`],
      'a host in capitals': ['https://AppleID.apple.com'],
      'the Origin "null" of an opaque origin': ['null'],
      'a host without a scheme': ['appleid.apple.com'],
      'an origin as a URL object': [new URL(PROVIDER_ORIGIN)],
      'a list with null in it': [PROVIDER_ORIGIN, null],
      null: null,
      true: true,
      'an object of origins': { origins: [PROVIDER_ORIGIN] },
      'a set of origins': new Set([PROVIDER_ORIGIN]),
    };
    const urls = Object.entries(malformed).flatMap(([name, crossSiteOrigins], index) => {
      const routes = [[`/api/v1/items/${index}`, { schema }], [`/items/${index}`, {}]];

      routes.forEach(([url, options]) => {
        assert.throws(
          () => fastify.post(url, { ...options, security: { auth: false, crossSiteOrigins } }, readRow),
          { name: 'Error', message: `Route POST ${url} ${CROSS_SITE_ORIGINS_FORM}` },
          `${url} ${name}`,
        );
      });

      return routes.map(([url]) => url);
    });

    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: { auth: false, crossSiteOrigins: [] }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${CROSS_SITE_ORIGINS_FORM}` },
    );
    assert.deepEqual([...urls, '/items/:id'].filter((url) => ['POST', 'PUT', 'PATCH'].some((method) => fastify.hasRoute({ method, url }))), []);
  });

  test('the hook refuses it on a route without auth: false, behind scopes too, and on a method the origin check never refuses, alone or among writes, under a prefix or not, and names the route with every method', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const refusals = [
      [{ security: { ...CROSS_SITE, auth: true } }, CROSS_SITE_ORIGINS_NOT_PUBLIC],
      [{ security: { ...CROSS_SITE, auth: true, scopes: [GROUPS_READ] } }, CROSS_SITE_ORIGINS_NOT_PUBLIC],
      ...['GET', 'HEAD', 'OPTIONS', ['GET', 'POST'], ['POST', 'HEAD'], ['PUT', 'PATCH', 'OPTIONS']].map((method) => [{ method }, CROSS_SITE_ORIGINS_METHOD]),
    ];

    PREFIXED_AND_FREE_URLS.forEach((url) => {
      refusals.forEach(([overrides, reason]) => {
        const route = createRoute({
          method: 'POST', url, security: CROSS_SITE, ...overrides,
        });

        assert.throws(
          () => checkRoute(route),
          { name: 'Error', message: `Route ${[route.method].flat().join(',')} ${url} ${reason}` },
          `${url} ${inspect(overrides)}`,
        );
      });
    });
  });

  test('the hook checks the form of the list before auth and the method, and auth before the method', () => {
    const checkRoute = createRouteHook(PREFIXES);

    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { auth: true, crossSiteOrigins: [] } })),
      { name: 'Error', message: `Route GET /api/v1/items ${CROSS_SITE_ORIGINS_FORM}` },
    );
    assert.throws(
      () => checkRoute(createRoute({ method: 'GET', security: { ...CROSS_SITE, auth: true } })),
      { name: 'Error', message: `Route GET /api/v1/items ${CROSS_SITE_ORIGINS_NOT_PUBLIC}` },
    );
  });

  test('the hook refuses config.crossSiteOrigins written by hand on every route, whatever its security, a malformed one or none among them, under a prefix or not, before the form of security, names the route with every method, and registers none of them', (t) => {
    const fastify = createAppWithoutPlugins(t);
    const { schema } = createRoute();
    const securities = [PUBLIC, GUARDED, CROSS_SITE, { auth: false, crossSiteOrigins: [] }, { auth: 'true' }, undefined];
    const configs = [
      { crossSiteOrigins: [PROVIDER_ORIGIN] },
      { crossSiteOrigins: [] },
      { crossSiteOrigins: null },
      { isPressureExempt: true, crossSiteOrigins: [PROVIDER_ORIGIN] },
    ];
    const cases = securities.flatMap((security) => configs.map((config) => ({ security, config })));
    const urls = cases.flatMap(({ security, config }, index) => [`/api/v1/items/${index}`, `/items/${index}`].map((url) => {
      assert.throws(
        () => fastify.post(url, { schema, security, config }, readRow),
        { name: 'Error', message: `Route POST ${url} ${HAND_WRITTEN_ORIGINS}` },
        `${url} ${inspect(security)} ${inspect(config)}`,
      );

      return url;
    }));

    assert.throws(
      () => fastify.route({
        method: ['PUT', 'PATCH'], url: '/items/:id', security: CROSS_SITE, config: { crossSiteOrigins: [PROVIDER_ORIGIN] }, handler: readRow,
      }),
      { name: 'Error', message: `Route PUT,PATCH /items/:id ${HAND_WRITTEN_ORIGINS}` },
    );
    assert.deepEqual([...urls, '/items/:id'].filter((url) => ['POST', 'PUT', 'PATCH'].some((method) => fastify.hasRoute({ method, url }))), []);
  });
});

describe('createRouteHook: the hook lists of a route', () => {
  test('the hook gives a route a list of its own for each hook it names, with what it was given in it, and names none it was not given', () => {
    const checkRoute = createRouteHook(PREFIXES);
    const { onRequest, onSend } = markHooks([], 'given');
    const given = Object.freeze([onRequest, onSend]);

    ROUTE_HOOK_NAMES.forEach((name) => {
      const listed = { method: 'GET', url: '/items', [name]: given };
      const single = { method: 'GET', url: '/items', [name]: onRequest };

      checkRoute(listed);
      checkRoute(single);

      assert.notEqual(listed[name], given, name);
      assert.equal(Object.isFrozen(listed[name]), false, name);
      assert.deepEqual([listed[name], single[name]], [[onRequest, onSend], [onRequest]], name);
    });

    const bare = { method: 'GET', url: '/items' };

    checkRoute(bare);

    assert.deepEqual(ROUTE_HOOK_NAMES.filter((name) => Object.hasOwn(bare, name)), []);
    assert.deepEqual(given, [onRequest, onSend]);
  });

  test('a hook list two routes share and a frozen one stay as they were after compress, the limiter and auth add hooks of their own: the app starts, and each route runs its own hooks once per request', async (t) => {
    const fastify = await createApp(t);
    const events = [];
    const shared = markHooks(events, 'shared');
    const frozen = markHooks(events, 'frozen');
    const sharedLists = Object.fromEntries(MARKED_HOOK_NAMES.map((name) => [name, [shared[name]]]));
    const frozenLists = Object.freeze(Object.fromEntries(MARKED_HOOK_NAMES.map((name) => [name, Object.freeze([frozen[name]])])));
    const { schema } = createRoute();
    const routes = {
      limited: { ...sharedLists, security: { auth: false, rateLimit: { max: 1, window: '1m' } } },
      open: { ...sharedLists, security: PUBLIC },
      guarded: { ...sharedLists, security: GUARDED },
      frozen: { ...frozenLists, security: PUBLIC },
    };

    fastify.addHook('onRoute', pushRouteHooks(events));
    Object.entries(routes).forEach(([name, options]) => {
      fastify.get(`/api/v1/items/${name}`, { ...options, schema }, readRow);
    });
    await fastify.ready();

    const requests = [['GET', 'limited'], ['GET', 'open'], ['GET', 'limited'], ['GET', 'guarded'], ['GET', 'frozen'], ['HEAD', 'open']];
    const responses = await mapSeries(requests, ([method, name]) => fastify.inject({ method, url: `/api/v1/items/${name}`, headers: COUNTED }));

    assert.deepEqual(sharedLists, Object.fromEntries(MARKED_HOOK_NAMES.map((name) => [name, [shared[name]]])));
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 429, 401, 200, 200]);
    assert.deepEqual(responses.map((response) => readRun(events, response)), [
      listRun(['shared', 'GET /api/v1/items/limited']),
      listRun(['shared', 'GET /api/v1/items/open']),
      listRefusedRun('shared', 'GET /api/v1/items/limited'),
      listRefusedRun('shared', 'GET /api/v1/items/guarded'),
      listRun(['frozen', 'GET /api/v1/items/frozen']),
      listRun(['shared', 'HEAD /api/v1/items/open']),
    ]);
  });
});

describe('createRouteHook: files', () => {
  const UPLOAD = createUploadConfig();
  const FILES = freezeDeep({ fields: { avatar: { maxSize: '5MB', mime: ['image/png'], image: 'avatar' } } });
  const ITEM_BODY = freezeDeep({ type: 'object', properties: { name: { type: 'string', maxLength: 20 } }, additionalProperties: false });
  const MEDIA_TYPES = ['application/json', 'multipart/form-data'];
  const OUT_OF_PLUGIN_REACH = 'has "files" and is out of reach of the multipart plugin, which reads the files of what is declared after it, in scopes opened after it';
  const NO_FORM_METHOD = 'has "files" and a method no form is sent with: files come with POST, PUT, PATCH';

  function createFileRoute(overrides = {}) {
    return createRoute({
      method: 'PATCH',
      schema: { body: ITEM_BODY, response: { 200: successEnvelope(createItem()) } },
      files: FILES,
      ...overrides,
    });
  }

  function createAppBehindMultipart(t) {
    const fastify = Fastify();

    t.after(() => fastify.close());
    fastify.addHook('onRoute', createRouteHook(PREFIXES, { upload: UPLOAD }));
    fastify.decorateRequest(FILES_DECORATOR, null);

    return fastify;
  }

  test('the hook reads the files of a route into its config under a key no author writes, beside the config of its author', () => {
    function failureLocation() {
      return '/failed';
    }

    const routeOptions = createFileRoute({ config: { failureLocation } });

    createRouteHook(PREFIXES, { upload: UPLOAD })(routeOptions);

    assert.deepEqual(routeOptions.config, { failureLocation, [FILE_OPTIONS]: readFileOptions(FILES, UPLOAD) });
  });

  test('the hook gives the body of the route both forms with the file fields, checks them as any body, and documents the file as binary', () => {
    const routeOptions = createFileRoute();
    const options = readFileOptions(FILES, UPLOAD);

    createRouteHook(PREFIXES, { upload: UPLOAD })(routeOptions);

    assert.deepEqual(Object.keys(routeOptions.schema.body.content), MEDIA_TYPES);
    assert.deepEqual(routeOptions.schema.body.content['multipart/form-data'].schema.properties.avatar, { const: null });
    assert.deepEqual(readDocumentedSchema(routeOptions.schema).body, withFileFields({ body: ITEM_BODY }, options, { isDocumented: true }).body);
    assert.equal(readDocumentedSchema(routeOptions.schema).body.content['multipart/form-data'].schema.properties.avatar.format, 'binary');
    assert.equal(routeOptions.preValidation.length, 1);
  });

  test('the hook gives a route with files and no schema a body of the files alone, and leaves a route without files as it was', () => {
    const bare = { method: 'POST', url: '/items', files: FILES };
    const plain = { method: 'POST', url: '/items', config: { isPlain: true } };
    const checkRoute = createRouteHook(PREFIXES, { upload: UPLOAD });

    checkRoute(bare);
    checkRoute(plain);

    assert.deepEqual(readDocumentedSchema(bare.schema).body, withFileFields({}, readFileOptions(FILES, UPLOAD), { isDocumented: true }).body);
    assert.deepEqual(plain, { method: 'POST', url: '/items', config: { isPlain: true } });
  });

  test('the hook refuses files on a route of a method no form is sent with, and names it with every method', () => {
    const checkRoute = createRouteHook(PREFIXES, { upload: UPLOAD });

    [['GET'], ['DELETE'], ['HEAD'], ['OPTIONS'], ['POST', 'GET'], ['PUT', 'DELETE']].forEach((methods) => {
      const method = methods.length === 1 ? methods[0] : methods;

      assert.throws(() => checkRoute(createFileRoute({ method, url: '/items' })), {
        name: 'Error',
        message: `Route ${methods.join(',')} /items ${NO_FORM_METHOD}`,
      }, methods.join(','));
    });
    ['POST', 'PUT', 'PATCH', ['POST', 'PUT', 'PATCH']].forEach((method) => {
      assert.doesNotThrow(() => checkRoute(createFileRoute({ method })), String(method));
    });
  });

  test('the hook refuses the files readFileOptions refuses and a body withFileFields refuses, names the route and keeps the TypeError as the cause', () => {
    const checkRoute = createRouteHook(PREFIXES, { upload: UPLOAD });
    const refused = [
      [{ files: null }, '"files" requires an object such as { fields: { avatar: { maxSize: "5MB", mime: ["image/png"], image: "avatar" } } }'],
      [{ files: { fields: {} } }, '"files" requires fields, a map of the file fields of the body'],
      [{ files: { fields: { avatar: { ...FILES.fields.avatar, maxSize: '11MB' } } } }, '"files.fields.avatar" has maxSize above config.upload.maxFileSize, 10 MB: the parser would cut the file there'],
      [{ schema: { body: { ...ITEM_BODY, properties: { avatar: { type: 'string', maxLength: 64 } } } } }, '"body" names "avatar", a field of "files": a file field is described by "files" alone'],
    ];

    refused.forEach(([overrides, message]) => {
      assert.throws(() => checkRoute(createFileRoute(overrides)), (error) => {
        assert.equal(error.name, 'Error', message);
        assert.equal(error.message, `Route PATCH /api/v1/items: ${message}`);
        assert.equal(error.cause.name, 'TypeError', message);
        assert.equal(error.cause.message, message);

        return true;
      });
    });
  });

  test('the hook created without the upload section of the config refuses every route with files, and names it', () => {
    assert.throws(() => createRouteHook(PREFIXES)(createFileRoute()), {
      name: 'Error',
      message: 'Route PATCH /api/v1/items: readFileOptions(files, uploadConfig) requires config.upload with its image profiles',
    });
  });

  test('the hook refuses a route with files on an instance the multipart plugin has not reached, under a prefix or not, names it with every method, and takes it behind the plugin', (t) => {
    const outside = Fastify();
    const behind = createAppBehindMultipart(t);
    const { schema } = createFileRoute();

    t.after(() => outside.close());
    outside.addHook('onRoute', createRouteHook(PREFIXES, { upload: UPLOAD }));

    assert.throws(() => outside.patch('/api/v1/items', { schema, security: PUBLIC, files: FILES }, readRow), {
      name: 'Error',
      message: `Route PATCH /api/v1/items ${OUT_OF_PLUGIN_REACH}`,
    });
    assert.throws(() => outside.route({
      method: ['PUT', 'PATCH'], url: '/items', files: FILES, handler: readRow,
    }), { name: 'Error', message: `Route PUT,PATCH /items ${OUT_OF_PLUGIN_REACH}` });
    assert.equal(outside.hasRoute({ method: 'PATCH', url: '/api/v1/items' }), false);

    behind.patch('/api/v1/items', { schema, security: PUBLIC, files: FILES }, readRow);
    behind.post('/items', { files: FILES }, readRow);

    assert.deepEqual([behind.hasRoute({ method: 'PATCH', url: '/api/v1/items' }), behind.hasRoute({ method: 'POST', url: '/items' })], [true, true]);
  });

  test('the hook called without an instance looks for no multipart plugin: it still reads the files', () => {
    const routeOptions = createFileRoute();

    createRouteHook(PREFIXES, { upload: UPLOAD })(routeOptions);

    assert.ok(Object.hasOwn(routeOptions.config, FILE_OPTIONS));
  });
});

describe('body in the content form', () => {
  const BODY = Object.freeze({
    content: {
      'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 10 } } } },
    },
  });

  async function createBodyApp(t) {
    const fastify = await createApp(t);
    const received = [];

    fastify.post('/items', { schema: { body: BODY } }, (request) => {
      received.push(request.body);

      return { isReceived: true };
    });

    return { fastify, received };
  }

  test('answers 415 to a media type the body does not name, and to a request without a body, before the handler', async (t) => {
    const { fastify, received } = await createBodyApp(t);
    const [text, empty] = await Promise.all([
      fastify.inject({
        method: 'POST', url: '/items', payload: 'name', headers: { 'content-type': 'text/plain' },
      }),
      fastify.inject({ method: 'POST', url: '/items' }),
    ]);

    [text, empty].forEach((response) => {
      assert.equal(response.statusCode, 415);
      assert.equal(response.json().code, 'UNSUPPORTED_MEDIA_TYPE_ERROR');
    });
    assert.deepEqual(received, []);
  });

  test('validates a body under a media type it names, with or without parameters in the request', async (t) => {
    const { fastify, received } = await createBodyApp(t);
    const [valid, withCharset, invalid] = await Promise.all([
      fastify.inject({ method: 'POST', url: '/items', payload: { name: 'Anna' } }),
      fastify.inject({
        method: 'POST', url: '/items', payload: '{"name":"Anna"}', headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      }),
      fastify.inject({ method: 'POST', url: '/items', payload: {} }),
    ]);

    assert.deepEqual([valid.statusCode, withCharset.statusCode, invalid.statusCode], [200, 200, 422]);
    assert.deepEqual(invalid.json().validation.map(({ column, operator }) => ({ column, operator })), [{ column: 'name', operator: 'required' }]);
    assert.deepEqual(received, [{ name: 'Anna' }, { name: 'Anna' }]);
  });

  test('keeps the preValidation hooks the route brings, after its own check', async (t) => {
    const fastify = await createApp(t);
    const calls = [];

    fastify.post('/items', {
      schema: { body: BODY },
      preValidation: async () => {
        calls.push('route');
      },
    }, () => ({ isReceived: true }));

    const [declared, undeclared] = await Promise.all([
      fastify.inject({ method: 'POST', url: '/items', payload: { name: 'Anna' } }),
      fastify.inject({
        method: 'POST', url: '/items', payload: 'name', headers: { 'content-type': 'text/plain' },
      }),
    ]);

    assert.deepEqual([declared.statusCode, undeclared.statusCode], [200, 415]);
    assert.deepEqual(calls, ['route']);
  });
});

describe('assertRouteContract: security', () => {
  test('accepts a route that says whether it needs authentication', () => {
    assert.doesNotThrow(() => assertRouteContract(createRoute({ security: { auth: false } })));
    assert.doesNotThrow(() => assertRouteContract(createRoute({ security: { auth: true } })));
    assert.doesNotThrow(() => assertRouteContract(createRoute({ security: { auth: true, scopes: ['items:read'] } })));
  });

  test('refuses a route that does not have the security option at all', () => {
    const routeOptions = {
      method: 'GET',
      url: '/api/v1/items',
      schema: { response: { 200: successEnvelope(createItem()) } },
    };

    assert.throws(() => assertRouteContract(routeOptions), NO_SECURITY);
  });

  test('refuses security that is not a plain object with a boolean auth', () => {
    const invalid = [undefined, null, true, false, 'none', [], [{ auth: false }], {}, { scopes: ['items:read'] }, { auth: 'no' }, { auth: 1 }, { auth: null }];

    invalid.forEach((security) => {
      assert.throws(() => assertRouteContract(createRoute({ security })), NO_SECURITY, JSON.stringify(security));
    });
  });

  test('names the route in the message, with every method of a route declared for several', () => {
    const routeOptions = createRoute({ method: ['GET', 'POST'], url: '/api/v1/orders/:id' });

    assert.throws(() => assertRouteContract({ ...routeOptions, security: undefined }), /GET\W+POST \/api\/v1\/orders\/:id\b.*security/);
    assert.throws(() => assertRouteContract({ ...routeOptions, schema: undefined }), /GET\W+POST \/api\/v1\/orders\/:id\b.*response/);
    assert.throws(() => assertRouteContract({ ...routeOptions, schema: { response: { 201: successEnvelope({}) } } }), /GET\W+POST \/api\/v1\/orders\/:id\b.*data/);
  });
});

describe('assertRouteContract: response', () => {
  test('refuses a route without a schema, without a response or with an empty one', () => {
    const schemas = [undefined, null, {}, { response: undefined }, { response: null }, { response: {} }];

    schemas.forEach((schema) => {
      assert.throws(() => assertRouteContract(createRoute({ schema })), NO_RESPONSE, JSON.stringify(schema));
    });
  });

  test('does not take default or an error status for a response of the route', () => {
    const typed = successEnvelope(createItem());

    assertRefused({
      'default only': { default: typed },
      '404 only': { 404: typed },
      '4xx and 500': { '4xx': typed, 500: typed },
      'default and 422': { default: typed, 422: typed },
      '1xx only': { 101: typed },
    }, NO_RESPONSE);
  });

  test('accepts a route that only redirects', () => {
    assertAccepted({
      302: { 302: {} },
      '3xx': { '3xx': {} },
      '3XX': { '3XX': { type: 'null' } },
      'a redirect next to an error': { 302: {}, 404: errorEnvelope },
    });
  });

  test('accepts a route that only answers 204', () => {
    assertAccepted({
      'an empty schema': { 204: {} },
      null: { 204: { type: 'null' } },
    });
  });

  test('checks 200 and not 204 when a route declares both', () => {
    assertAccepted({ 'typed 200': { 200: successEnvelope(createItem()), 204: {} } });
    assertRefused({ 'untyped 200': { 200: successEnvelope({}), 204: { type: 'null' } } }, NO_TYPED_DATA);
  });

  test("takes '2xx' in either case for a success entry", () => {
    assertAccepted({
      '2xx': { '2xx': successEnvelope(createItem()) },
      '2XX': { '2XX': successEnvelope(createItem()) },
    });
    assertRefused({
      '2xx': { '2xx': successEnvelope({}) },
      '2XX': { '2XX': successEnvelope({}) },
    }, NO_TYPED_DATA);
  });

  test('checks every success entry, not only the first one', () => {
    const typed = successEnvelope(createItem());
    const untyped = successEnvelope({});

    assertRefused({
      '201 after 200': { 200: typed, 201: untyped },
      '200 before 2xx': { 200: untyped, '2xx': typed },
      '2xx after 200': { 200: typed, '2xx': untyped },
      '200 next to a redirect': { 200: untyped, 302: {} },
    }, NO_TYPED_DATA);
  });

  test('does not look at what other statuses declare next to a typed success', () => {
    assertAccepted({
      'error statuses': { 200: successEnvelope(createItem()), 404: errorEnvelope, 422: errorEnvelope },
      'an untyped default': { 200: successEnvelope(createItem()), default: {} },
      'a redirect': { 201: successEnvelope(createItem()), 303: {} },
    });
  });
});

describe('assertRouteContract: typed data', () => {
  test('refuses a success entry that does not declare data', () => {
    assertRefused({
      'no data among the properties': { 200: { type: 'object', properties: { status: { type: 'string' } } } },
      'no properties': { 200: { type: 'object' } },
      'an empty schema': { 200: {} },
      true: { 200: true },
    }, NO_TYPED_DATA);
  });

  test('refuses data that is an empty schema, true or not a schema', () => {
    assertUntyped({
      'an empty schema': {},
      true: true,
      null: null,
      'a type name': 'object',
    });
  });

  test('refuses an object that does not list its properties', () => {
    assertUntyped({
      'no properties': { type: 'object' },
      'nullable, no properties': { type: ['object', 'null'] },
      'closed, no properties': { type: 'object', additionalProperties: false },
      'an open dictionary': { type: 'object', additionalProperties: true },
      'properties left open': { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: true },
      'a dictionary of anything': { type: 'object', additionalProperties: {} },
      'a pattern of anything': { type: 'object', patternProperties: { '^meta_': {} } },
    });
  });

  test('refuses an array without typed items', () => {
    assertUntyped({
      'no items': { type: 'array' },
      'nullable, no items': { type: ['array', 'null'] },
      'items of anything': { type: 'array', items: {} },
      'items: true': { type: 'array', items: true },
      'items that do not list their properties': { type: 'array', items: { type: 'object' } },
    });
  });

  test('refuses an untyped schema however deep it is nested', () => {
    assertUntyped({
      'a property': { type: 'object', properties: { id: { type: 'integer' }, details: {} } },
      'a property of a property': { type: 'object', properties: { owner: { type: 'object', properties: { settings: { type: 'object' } } } } },
      'the items of a property': { type: 'object', properties: { tags: { type: 'array' } } },
      'a property of an item': { type: 'array', items: { type: 'object', properties: { payload: {} } } },
      'a value of a dictionary': { type: 'object', additionalProperties: { type: 'object', additionalProperties: true } },
      'a branch of a property': { type: 'object', properties: { owner: { anyOf: [{ type: 'null' }, {}] } } },
    });
  });

  test('refuses a $ref: the hook does not see what it points to', () => {
    assertUntyped({
      data: { $ref: 'item#' },
      'a property': { type: 'object', properties: { owner: { $ref: 'user#' } } },
      'the items': { type: 'array', items: { $ref: '#/definitions/item' } },
    });
  });

  test('refuses anyOf, oneOf and allOf with an untyped branch or without branches', () => {
    ['anyOf', 'oneOf', 'allOf'].forEach((keyword) => {
      assertUntyped({
        [`${keyword} with an empty branch`]: { [keyword]: [createItem(), {}] },
        [`${keyword} with a branch that lists no properties`]: { [keyword]: [createItem(), { type: 'object' }] },
        [`${keyword} without branches`]: { [keyword]: [] },
        [`${keyword} that is not a list`]: { [keyword]: createItem() },
      });
    });
  });

  test('accepts an object that lists its properties', () => {
    assertTyped({
      flat: createItem(),
      nested: { type: 'object', properties: { id: { type: 'integer' }, owner: { type: 'object', properties: { settings: createItem() } } } },
      nullable: { type: ['object', 'null'], properties: { id: { type: 'integer' } } },
      closed: { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: false },
      'with required': { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    });
  });

  test('accepts an array with typed items', () => {
    assertTyped({
      'of objects': { type: 'array', items: createItem() },
      'of scalars': { type: 'array', items: { type: 'string' } },
      'of arrays': { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
      nullable: { type: ['array', 'null'], items: createItem() },
    });
  });

  test('accepts a scalar and null', () => {
    assertTyped({
      string: { type: 'string' },
      integer: { type: 'integer' },
      number: { type: 'number' },
      boolean: { type: 'boolean' },
      null: { type: 'null' },
      'a nullable string': { type: ['string', 'null'] },
      'a string with a format': { type: 'string', format: 'date-time' },
      'a string with an enum': { type: 'string', enum: ['active', 'blocked'] },
    });
  });

  test('accepts a const without a type, and an enum only next to a type', () => {
    assertTyped({
      const: { const: 'active' },
      'enum of strings': { type: 'string', enum: ['active', 'blocked'] },
    });
    assertUntyped({
      'enum without a type, which is written as it is': { enum: ['active', 'blocked'] },
    });
  });

  test('refuses an object whose list of properties is empty', () => {
    assertUntyped({
      'no property at all': { type: 'object', properties: {} },
      'no pattern at all': { type: 'object', patternProperties: {} },
    });
  });

  test('accepts anyOf, oneOf and allOf of typed branches', () => {
    const total = { type: 'object', properties: { total: { type: 'integer' } } };

    ['anyOf', 'oneOf', 'allOf'].forEach((keyword) => {
      assertTyped({
        [`${keyword} of two objects`]: { [keyword]: [createItem(), total] },
        [`${keyword} inside a property`]: { type: 'object', properties: { owner: { [keyword]: [createItem(), total] } } },
        [`${keyword} inside the items`]: { type: 'array', items: { [keyword]: [createItem(), total] } },
      });
    });
    assertTyped({
      'anyOf of an object and null': { anyOf: [createItem(), { type: 'null' }] },
      'oneOf of an object and an array of objects': { oneOf: [createItem(), { type: 'array', items: createItem() }] },
    });
  });

  test('accepts a dictionary with typed values and typed patternProperties as a named field, at any depth', () => {
    const labels = { type: 'object', additionalProperties: { type: 'string' } };
    const prices = { type: 'object', patternProperties: { '^price_': { type: 'number' } } };

    assertTyped({
      'a dictionary of strings': { type: 'object', properties: { labels } },
      'a dictionary of objects': { type: 'object', properties: { owners: { type: 'object', additionalProperties: createItem() } } },
      'a pattern': { type: 'object', properties: { prices } },
      'a dictionary in a row of a list': { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, labels } } },
      'a dictionary in a branch': { anyOf: [{ type: 'object', properties: { labels } }, { type: 'null' }] },
    });
  });

  test('refuses a dictionary as data itself, as a row of a list and as a branch of either: it would let every column of its type out', () => {
    assertUntyped({
      'a dictionary of strings': { type: 'object', additionalProperties: { type: 'string' } },
      'a dictionary of objects': { type: 'object', additionalProperties: createItem() },
      'a pattern': { type: 'object', patternProperties: { '^price_': { type: 'number' } } },
      'properties with a typed rest': { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: { type: 'string' } },
      'a list of dictionaries': { type: 'array', items: { type: 'object', additionalProperties: { type: 'string' } } },
      'a list of lists of patterns': { type: 'array', items: { type: 'array', items: { type: 'object', patternProperties: { '^id$': { type: 'integer' } } } } },
      'a dictionary in a branch': { anyOf: [{ type: 'object', additionalProperties: { type: 'string' } }, { type: 'null' }] },
      'a dictionary under then': { ...createItem(), if: { required: ['id'] }, then: { type: 'object', additionalProperties: { type: 'string' } } },
    });
  });

  test('refuses a dictionary under a named field everywhere json() is refused: as the rows of its list, its branch or a value of a map', () => {
    const labels = { type: 'object', additionalProperties: { type: 'string' } };

    assertUntyped({
      'the rows of a named list': { type: 'object', properties: { rows: { type: 'array', items: labels } } },
      'the rows of a named list of lists': { type: 'object', properties: { rows: { type: 'array', items: { type: 'array', items: labels } } } },
      'a branch of a named field': { type: 'object', properties: { labels: { anyOf: [labels, { type: 'null' }] } } },
      'a value of a map': { type: 'object', properties: { groups: { type: 'object', additionalProperties: labels } } },
      'a row of a list of the data list': listEnvelope({ type: 'object', properties: { children: { type: 'array', items: labels } } }).properties.data,
    });
  });

  test('takes a nullable dictionary as a named field, and refuses a rest that is not a plain object: the serializer reads any value there as a schema', () => {
    class Rest {}
    const rest = Object.assign(new Rest(), { type: 'string' });

    assertTyped({ 'a nullable dictionary': { type: 'object', properties: { labels: { type: ['object', 'null'], additionalProperties: { type: 'string' } } } } });
    assertUntyped({
      'a rest of a class': { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: rest },
      'a rest of a class in a named field': { type: 'object', properties: { labels: { type: 'object', additionalProperties: rest } } },
    });
  });

  test('accepts the envelopes of schemas/common around typed data and refuses them around untyped', () => {
    assertAccepted({
      successEnvelope: { 200: successEnvelope(createItem()) },
      listEnvelope: { 200: listEnvelope(createItem()) },
    });
    assertRefused({
      'successEnvelope without data': { 200: successEnvelope() },
      'listEnvelope of anything': { 200: listEnvelope({}) },
    }, NO_TYPED_DATA);
  });

  test('checks the schema that holds anyOf, oneOf or allOf, not only its branches', () => {
    assertUntyped({
      'open next to anyOf': { type: 'object', additionalProperties: true, anyOf: [createItem()] },
      'open next to oneOf': { type: 'object', additionalProperties: true, oneOf: [createItem()] },
      'open next to allOf': { type: 'object', additionalProperties: true, allOf: [createItem()] },
      'an untyped property next to anyOf': { type: 'object', properties: { details: {} }, anyOf: [createItem()] },
      'an open pattern next to anyOf': { anyOf: [createItem()], patternProperties: { '^pass': {} } },
      'an open pattern next to oneOf': { oneOf: [createItem()], patternProperties: { '^pass': {} } },
      'a pattern of true next to allOf': { allOf: [createItem()], patternProperties: { '^pass': true } },
      'a dictionary of anything next to allOf': { allOf: [createItem()], additionalProperties: {} },
      'open items next to anyOf': { anyOf: [{ type: 'array', items: createItem() }], items: { type: 'object', additionalProperties: true } },
    });
  });

  test('refuses if, then and else on a schema that is not typed itself: it writes the value alone on one of the roads', () => {
    const condition = { type: 'object', properties: { kind: { const: 'user' } }, required: ['kind'] };

    assertUntyped({
      'if alone': { if: createItem() },
      'then alone': { then: createItem() },
      'else alone': { else: createItem() },
      'if and then': { if: condition, then: createItem() },
      'if and else': { if: createItem(), else: createItem() },
      'then and else without if': { then: createItem(), else: createItem() },
      'all three, each one typed': { if: createItem(), then: createItem(), else: createItem() },
      'a branch that is only if': { allOf: [{ if: createItem() }] },
      'a branch that is only then': { anyOf: [{ then: createItem() }] },
      'a property that is only if': { type: 'object', properties: { owner: { if: createItem() } } },
      'a typed schema with an open then': { ...createItem(), if: condition, then: { type: 'object', additionalProperties: true } },
      'a typed schema with an open else': { ...createItem(), if: condition, else: { type: 'object' } },
    });
  });

  test('accepts a schema that names a type next to its branches, and an "if" that is only a condition', () => {
    const total = { type: 'object', properties: { total: { type: 'integer' } } };

    assertTyped({
      'a type next to allOf': { type: 'object', allOf: [createItem(), total] },
      'a type next to anyOf': { type: 'object', anyOf: [createItem(), total] },
      'typed properties next to oneOf': { type: 'object', properties: { id: { type: 'integer' } }, oneOf: [createItem(), total] },
      'if with required only': { ...createItem(), if: { type: 'object', required: ['id'] }, then: total },
      'if without a type': { ...createItem(), if: { required: ['id'] }, then: total },
      'a typed schema with typed then and else': {
        ...createItem(), if: createItem(), then: total, else: createItem(),
      },
      'a condition next to a list of branches': { anyOf: [createItem()], if: { required: ['id'] }, then: total },
    });
  });

  test('reads data only from an envelope nothing is merged into', () => {
    const open = { type: 'object', properties: { data: { type: 'object', additionalProperties: true } } };
    const envelope = successEnvelope(createItem());

    assertRefused({
      'allOf on the envelope': { 200: { ...envelope, allOf: [open] } },
      'anyOf on the envelope': { 200: { ...envelope, anyOf: [open] } },
      'oneOf on the envelope': { 200: { ...envelope, oneOf: [open] } },
      'then on the envelope': { 200: { ...envelope, if: { type: 'object' }, then: open } },
      'else on the envelope': { 200: { ...envelope, if: { type: 'string' }, else: open } },
      'a $ref next to the properties': { 200: { $ref: 'open-envelope#', properties: { data: createItem() } } },
      'an envelope inside allOf': { 200: { allOf: [envelope] } },
      'allOf inside a media type': { 200: { content: { 'application/json': { schema: { ...envelope, allOf: [open] } } } } },
    }, NO_TYPED_DATA);
    assertAccepted({
      'if alone, which the serializer never merges': { 200: { ...envelope, if: { type: 'object' } } },
    });
  });

  // The closed side of a merge gives "false" for every property only the other side names, and the serializer
  // writes a value under the schema "false" as it is.
  test('refuses additionalProperties: false on or under a schema the serializer merges', () => {
    const closedItem = { ...createItem(), additionalProperties: false };
    const extension = { type: 'object', properties: { owner: createItem() } };

    assertUntyped({
      'allOf of a closed base and an extension': { allOf: [closedItem, extension] },
      'allOf of an extension and a closed base': { allOf: [extension, closedItem] },
      'a closed holder of allOf': { type: 'object', additionalProperties: false, allOf: [createItem()] },
      'a closed holder of anyOf': { type: 'object', additionalProperties: false, anyOf: [extension] },
      'a closed holder of oneOf': { type: 'object', additionalProperties: false, oneOf: [extension] },
      'a closed object with then': { ...closedItem, if: { required: ['id'] }, then: extension },
      'a closed object with else': { ...closedItem, if: { required: ['missing'] }, else: extension },
      'a closed object nested in a branch': { allOf: [{ type: 'object', properties: { owner: closedItem } }, extension] },
      'closed items inside a branch': { anyOf: [{ type: 'array', items: closedItem }] },
      'a nullable closed entity': { anyOf: [closedItem, { type: 'null' }] },
      'a closed dictionary value under a merge': { allOf: [{ type: 'object', additionalProperties: closedItem }] },
    });
    assertTyped({
      'a closed object': closedItem,
      'a closed object above a merge': { ...closedItem, properties: { owner: { anyOf: [createItem(), { type: 'null' }] } } },
      'closed items of a plain array': { type: 'array', items: closedItem },
      'a closed condition, which is never merged': { ...createItem(), if: { type: 'object', additionalProperties: false }, then: createItem() },
    });
  });

  test('says what counts as typed', () => {
    assert.throws(() => assertRouteContract(createDataRoute({ type: 'array' })), {
      name: 'Error',
      message: 'Route GET /api/v1/items has no typed "data" in the response schema of 200: every schema needs a "type", '
        + 'an object also "properties", an array "items"; $ref, {} and additionalProperties: true are not accepted, '
        + 'nor additionalProperties: false on or under anyOf, oneOf, allOf, then and else; '
        + 'a field of free JSON is declared with json(), and json() and a map of keys (patternProperties, a typed additionalProperties) '
        + 'are taken only as the value of a named field',
    });
  });

  test('accepts json() as a named field, in the properties of the items of a list too, and nullable(json())', () => {
    assertTyped({
      'a property': { type: 'object', properties: { id: { type: 'integer' }, profile: json() } },
      'a property with a description': { type: 'object', properties: { meta: json('Free settings') } },
      'a nullable property': { type: 'object', properties: { profile: nullable(json()) } },
      'a property of the items of a list': { type: 'array', items: { type: 'object', properties: { payload: json() } } },
      'a property of a nested object': { type: 'object', properties: { owner: { type: 'object', properties: { settings: json() } } } },
    });
    assertAccepted({ 'a list of items with a json() field': { 200: listEnvelope({ type: 'object', properties: { id: { type: 'integer' }, meta: json() } }) } });
  });

  test('refuses json() as data itself, as the items of a list, as a map of any keys and as a branch', () => {
    assertUntyped({
      'data itself': json(),
      'nullable data itself': nullable(json()),
      'the items of a list': { type: 'array', items: json() },
      additionalProperties: { type: 'object', additionalProperties: json() },
      'additionalProperties next to properties': { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: json() },
      patternProperties: { type: 'object', patternProperties: { '^meta_': json() } },
      'a branch of data': { anyOf: [json(), { type: 'null' }] },
      'a branch of a property': { type: 'object', properties: { profile: { anyOf: [json(), { type: 'null' }] } } },
    });
    assertRefused({ 'a list of json()': { 200: listEnvelope(json()) } }, NO_TYPED_DATA);
  });

  test('requires the options of a route, with its url', () => {
    [undefined, null, 'GET /api/v1/items', [createRoute()], createRoute({ url: undefined }), createRoute({ url: ['/api/v1/items'] })].forEach((routeOptions) => {
      assert.throws(() => assertRouteContract(routeOptions), { name: 'TypeError', message: /requires the options of a route, with its url/ }, inspect(routeOptions));
    });
  });

  test('refuses a $ref whatever stands next to it', () => {
    assertUntyped({
      'a $ref next to a type and properties': { $ref: 'item#', type: 'object', properties: { id: { type: 'integer' } } },
    });
  });
});

describe('assertRouteContract: response by media type', () => {
  test('checks the JSON media type of a response in the content form', () => {
    assertAccepted({
      'typed application/json': { 200: { content: { 'application/json': { schema: successEnvelope(createItem()) } } } },
      'typed */*': { 200: { content: { '*/*': { schema: successEnvelope(createItem()) } } } },
    });
    assertRefused({
      'untyped application/json': { 200: { content: { 'application/json': { schema: successEnvelope({}) } } } },
      'untyped +json': { 200: { content: { 'application/vnd.api+json': { schema: successEnvelope({}) } } } },
      'untyped */*, which Fastify serializes a JSON reply with': { 200: { content: { '*/*': { schema: successEnvelope({}) } } } },
      'untyped application/json next to a file': {
        200: { content: { 'text/csv': { schema: { type: 'string' } }, 'application/json': { schema: successEnvelope({}) } } },
      },
    }, NO_TYPED_DATA);
  });

  test('exempts a response that has no JSON media type: it is a file or a stream', () => {
    assertAccepted({
      'text/csv': { 200: { content: { 'text/csv': { schema: { type: 'string' } } } } },
      'application/octet-stream': { 200: { content: { 'application/octet-stream': { schema: { type: 'string' } } } } },
    });
  });

  test('refuses a content form that names no media type, and reads a JSON media type in any letter case', () => {
    assertRefused({
      'no media type': { 200: { content: {} } },
      'untyped Application/JSON': { 200: { content: { 'Application/JSON': { schema: successEnvelope({}) } } } },
    }, NO_TYPED_DATA);
  });
});

describe('assertRouteContract: path parameters', () => {
  test('refuses a parameter of the path that has no params schema or one whose properties do not name it, a name of the prototype too, and names the route and the parameter', () => {
    assertUndeclared([
      ['/api/v1/items/:id', undefined, 'id'],
      ['/api/v1/items/:id', { type: 'object' }, 'id'],
      ['/api/v1/items/:id', { type: 'object', additionalProperties: { type: 'string', maxLength: 36 } }, 'id'],
      ['/api/v1/items/:id', { $ref: 'item-params#' }, 'id'],
      ['/api/v1/items/:id', declareParams('itemId'), 'id'],
      ['/api/v1/items/:id', declareParams('Id'), 'id'],
      ['/api/v1/items/:constructor', declareParams('id'), 'constructor'],
      ['/api/v1/items/:toString', declareParams('id'), 'toString'],
      ['/api/v1/groups/:groupId/members/:userId', declareParams('groupId'), 'userId'],
      ['/api/v1/groups/:groupId/members/:userId', declareParams('userId'), 'groupId'],
    ]);
  });

  test('takes a route whose params schema declares each parameter of its path, and a path without one', () => {
    assertDeclared({
      '/api/v1/items': undefined,
      '/api/v1/items/:id': idParam('Item id'),
      '/api/v1/groups/:groupId/members/:userId': declareParams('groupId', 'userId'),
      '/api/v1/items/:id/copy': freezeDeep(declareParams('id')),
    });
  });

  test('takes "::", a colon of the path, and "*", its wildcard, for no parameter', () => {
    assertDeclared({
      '/api/v1/time/::now': undefined,
      '/api/v1/files/*': undefined,
      '/api/v1/a::b/:id': declareParams('id'),
      '/api/v1/files/:id/*': declareParams('id'),
    });
    assertUndeclared([
      ['/api/v1/a::b/:id', undefined, 'id'],
      ['/api/v1/time/:::id', undefined, 'id'],
    ]);
  });

  test('reads the name of a parameter up to its regexp, whatever the regexp holds', () => {
    assertDeclared({
      '/api/v1/items/:id(^\\d+)': declareParams('id'),
      '/api/v1/times/:time(^\\d{2}:\\d{2}$)': declareParams('time'),
      '/api/v1/kinds/:kind(^(?:in|out)$)/:id': declareParams('kind', 'id'),
      '/api/v1/marks/:mark(^\\)$)/:id': declareParams('mark', 'id'),
    });
    assertUndeclared([
      ['/api/v1/items/:id(^\\d+)', declareParams('id(^\\d+)'), 'id'],
      ['/api/v1/kinds/:kind(^(?:in|out)$)/:id', declareParams('kind'), 'id'],
      ['/api/v1/marks/:mark(^\\)$)/:id', declareParams('mark'), 'id'],
    ]);
  });

  test('reads several parameters in one segment, split by a static part', () => {
    assertDeclared({
      '/api/v1/flights/:from-:to': declareParams('from', 'to'),
      '/api/v1/files/:name.:extension': declareParams('name', 'extension'),
      '/api/v1/ranges/:from(^\\d+)-:to(^\\d+)': declareParams('from', 'to'),
      '/api/v1/pages/:slug.html': declareParams('slug'),
    });
    assertUndeclared([
      ['/api/v1/flights/:from-:to', declareParams('from'), 'to'],
      ['/api/v1/flights/:from-:to', declareParams('from-:to'), 'from'],
      ['/api/v1/ranges/:from(^\\d+)-:to(^\\d+)', declareParams('from'), 'to'],
    ]);
  });

  test('reads the name of an optional parameter without its "?"', () => {
    assertDeclared({ '/api/v1/items/:id?': declareParams('id') });
    assertUndeclared([['/api/v1/items/:id?', declareParams('id?'), 'id']]);
  });
});

describe('isJsonField and rememberSourceSchema', () => {
  test('isJsonField tells the field of json() from any other schema', () => {
    assert.equal(isJsonField(json()), true);
    assert.equal(isJsonField(nullable(json('Meta'))), true);
    [FREE_JSON, { json: 'true' }, null, undefined, 'json', [json()]].forEach((value, index) => assert.equal(isJsonField(value), false, String(index)));
  });

  test('rememberSourceSchema returns the route schema and makes readDocumentedSchema show the source', () => {
    const source = { querystring: { type: 'object', properties: { code: { type: 'string', maxLength: 5, pattern: CODE_PATTERN } } } };
    const prepared = { querystring: { type: 'object', properties: { code: { type: 'string', maxLength: 5 } } } };

    assert.equal(rememberSourceSchema(prepared, source), prepared);
    assert.deepEqual(readDocumentedSchema(prepared), source);
  });

  test('rememberSourceSchema refuses what is not a schema object', () => {
    [[null, {}], [{}, null], ['schema', {}]].forEach(([routeSchema, source], index) => {
      assert.throws(() => rememberSourceSchema(routeSchema, source), { name: 'TypeError', message: /rememberSourceSchema/ }, String(index));
    });
  });
});

describe('dropSchemaMarkers', () => {
  test('takes the json marker off every field at any depth and keeps a field named "json"', () => {
    const schema = freezeDeep({
      type: 'object',
      properties: {
        profile: json('Profile'),
        json: { type: 'string', maxLength: 10 },
        items: { type: 'array', items: { type: 'object', properties: { meta: nullable(json()) } } },
      },
    });

    assert.deepEqual(dropSchemaMarkers(schema), {
      type: 'object',
      properties: {
        profile: { type: 'object', additionalProperties: true, description: 'Profile' },
        json: { type: 'string', maxLength: 10 },
        items: { type: 'array', items: { type: 'object', properties: { meta: { type: ['object', 'null'], additionalProperties: true } } } },
      },
    });
  });

  test('leaves a schema without the marker equal to what it was, and what is not a schema as it is', () => {
    const schema = { type: 'object', properties: { name: { type: 'string', maxLength: 10 } } };

    assert.deepEqual(dropSchemaMarkers(schema), schema);
    [true, false, null, undefined].forEach((value) => assert.equal(dropSchemaMarkers(value), value));
  });
});

describe('readDocumentedSchema', () => {
  test('returns the schema the author wrote, before the gate and the finite guards', () => {
    const querystring = createCodeQuery();
    const response = { 200: successEnvelope(createItem()) };
    const routeOptions = createRoute({ schema: freezeDeep({ querystring, response }) });

    createRouteHook(PREFIXES)(routeOptions);

    assert.notDeepEqual(routeOptions.schema.querystring, querystring);
    assert.deepEqual(readDocumentedSchema(routeOptions.schema), { querystring: createCodeQuery(), response });
  });

  test('drops the json marker in every request part and every response, wherever it sits', () => {
    const routeOptions = createRoute({
      schema: {
        body: {
          type: 'object',
          properties: {
            profile: json(),
            tags: { type: 'array', items: json() },
            extra: { type: 'object', additionalProperties: json() },
          },
        },
        headers: { type: 'object', properties: { 'x-meta': json() } },
        response: {
          200: successEnvelope({ type: 'object', properties: { id: { type: 'integer' }, profile: nullable(json('Free settings')) } }),
        },
      },
    });

    createRouteHook(PREFIXES)(routeOptions);

    assert.deepEqual(readDocumentedSchema(routeOptions.schema), {
      body: {
        type: 'object',
        properties: {
          profile: FREE_JSON,
          tags: { type: 'array', items: FREE_JSON },
          extra: { type: 'object', additionalProperties: FREE_JSON },
        },
      },
      headers: { type: 'object', properties: { 'x-meta': FREE_JSON } },
      response: {
        200: successEnvelope({
          type: 'object',
          properties: {
            id: { type: 'integer' },
            profile: { type: ['object', 'null'], additionalProperties: true, description: 'Free settings' },
          },
        }),
      },
    });
  });

  test('drops the json marker in a body and a response in the content form, and keeps what a media type says besides', () => {
    const examples = { sample: { value: { profile: { theme: 'dark' } } } };
    const routeOptions = createRoute({
      schema: {
        body: { content: { 'application/json': { schema: { type: 'object', properties: { profile: json() } }, examples } } },
        response: {
          200: {
            description: 'The item',
            content: { 'application/json': { schema: successEnvelope({ type: 'object', properties: { profile: json() } }), examples } },
          },
          204: { type: 'null' },
        },
      },
    });

    createRouteHook(PREFIXES)(routeOptions);

    const documented = readDocumentedSchema(routeOptions.schema);

    assert.deepEqual(documented, {
      body: { content: { 'application/json': { schema: { type: 'object', properties: { profile: FREE_JSON } }, examples } } },
      response: {
        200: {
          description: 'The item',
          content: { 'application/json': { schema: successEnvelope({ type: 'object', properties: { profile: FREE_JSON } }), examples } },
        },
        204: { type: 'null' },
      },
    });
    assert.equal(documented.body.content['application/json'].examples, examples);
    assert.equal(documented.response[200].content['application/json'].examples, examples);
  });

  test('names the query querystring, as Fastify does at ready()', () => {
    const query = createCodeQuery();
    const routeOptions = createRoute({ schema: { query, response: { 200: successEnvelope(createItem()) } } });

    createRouteHook(PREFIXES)(routeOptions);

    const documented = readDocumentedSchema(routeOptions.schema);

    assert.deepEqual(documented.querystring, query);
    assert.equal(Object.hasOwn(documented, 'query'), false);
    assert.deepEqual(readDocumentedSchema({ querystring: query }), { querystring: query });
  });

  test('reads a schema the hook has not seen as it is, without the json marker and without writing to it', () => {
    const routeSchema = freezeDeep({ tags: ['Items'], body: { type: 'object', properties: { profile: json() } } });

    assert.deepEqual(readDocumentedSchema(routeSchema), { tags: ['Items'], body: { type: 'object', properties: { profile: FREE_JSON } } });
    assert.deepEqual(routeSchema.body.properties.profile, json());
  });

  test('requires the schema object of a route', () => {
    [undefined, null, 'schema', [{ body: createItem() }]].forEach((routeSchema) => {
      assert.throws(() => readDocumentedSchema(routeSchema), { name: 'TypeError', message: /requires the schema object of a route/ });
    });
  });

  // Fastify writes the querystring alias and a mark of its own into the schema object of a route at ready():
  // the source is still found by that object.
  test('reads the source of a route the app registered, also after ready() and for its HEAD twin', async (t) => {
    const fastify = await createApp(t);
    const routes = [];
    const response = { 200: successEnvelope({ type: 'object', properties: { id: { type: 'integer' }, profile: json() } }) };

    fastify.addHook('onRoute', (routeOptions) => {
      routes.push(routeOptions);
    });
    fastify.get('/api/v1/items', { schema: { query: createCodeQuery(), response }, security: PUBLIC }, readRow);
    await fastify.ready();

    assert.deepEqual(routes.map(({ method }) => method), ['GET', 'HEAD']);
    routes.forEach((routeOptions) => {
      assert.deepEqual(readDocumentedSchema(routeOptions.schema), {
        querystring: createCodeQuery(),
        response: { 200: successEnvelope({ type: 'object', properties: { id: { type: 'integer' }, profile: FREE_JSON } }) },
      }, routeOptions.method);
    });
  });
});

describe('route contract in the app', () => {
  test('a root route under /api without security makes fastify.get() throw and is not registered', async (t) => {
    const fastify = await createApp(t);

    assert.throws(
      () => fastify.get('/api/v1/items', { schema: { response: { 200: successEnvelope(createItem()) } } }, readRow),
      NO_SECURITY,
    );
    assert.equal(fastify.hasRoute({ method: 'GET', url: '/api/v1/items' }), false);

    const response = await fastify.inject('/api/v1/items');

    assert.equal(response.statusCode, 404);
    assert.equal(response.json().code, 'NOT_FOUND_ERROR');
  });

  test('a root route under /api without a typed response makes fastify.get() throw and is not registered', async (t) => {
    const fastify = await createApp(t);

    assert.throws(() => fastify.get('/api/v1/items', { security: PUBLIC }, readRow), NO_RESPONSE);
    assert.throws(
      () => fastify.get('/api/v1/items', { schema: { response: { 200: successEnvelope({}) } }, security: PUBLIC }, readRow),
      NO_TYPED_DATA,
    );
    assert.equal(fastify.hasRoute({ method: 'GET', url: '/api/v1/items' }), false);

    const response = await fastify.inject('/api/v1/items');

    assert.equal(response.statusCode, 404);
    assert.equal(response.json().code, 'NOT_FOUND_ERROR');
  });

  test('names every method when fastify.route() declares several', async (t) => {
    const fastify = await createApp(t);

    assert.throws(
      () => fastify.route({ method: ['GET', 'POST'], url: '/api/v1/items', handler: readRow }),
      /GET\W+POST \/api\/v1\/items\b.*security/,
    );
  });

  test('a root route under /api whose security.scopes the catalog does not know makes fastify.get() throw and is not registered, and a valid one is guarded', async (t) => {
    const fastify = await createApp(t);
    const schema = { response: { 200: successEnvelope(createItem()) } };

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: { auth: true, scopes: ['groups:write'] } }, readRow),
      { message: `Route GET /api/v1/items: ${unknownScopeMessage('groups:write')}` },
    );
    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: { auth: false, scopes: [GROUPS_READ] } }, readRow),
      { message: `Route GET /api/v1/items ${SCOPES_WITHOUT_AUTH}` },
    );
    assert.equal(fastify.hasRoute({ method: 'GET', url: '/api/v1/items' }), false);

    fastify.get('/api/v1/items/scoped', { schema, security: SCOPED }, readRow);

    const [missing, guarded] = await Promise.all(['/api/v1/items', '/api/v1/items/scoped'].map((url) => fastify.inject(url)));

    assert.deepEqual([missing.statusCode, missing.json().code], [404, 'NOT_FOUND_ERROR']);
    assert.deepEqual([guarded.statusCode, guarded.json().code], [401, 'AUTHENTICATION_ERROR']);
  });

  test('a route with a key of security that no guard reads makes fastify.get() throw and is not registered, under /api and outside it', async (t) => {
    const fastify = await createApp(t);
    const schema = { response: { 200: successEnvelope(createItem()) } };

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: { auth: true, scope: [GROUPS_READ] } }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${unreadKeyMessage('scope')}` },
    );
    assert.throws(
      () => fastify.get('/items', { security: { auth: false, featureFlag: { name: 'beta' } } }, readRow),
      { name: 'Error', message: `Route GET /items ${unreadKeyMessage('featureFlag')}` },
    );
    assert.deepEqual(['/api/v1/items', '/items'].map((url) => fastify.hasRoute({ method: 'GET', url })), [false, false]);

    const responses = await Promise.all(['/api/v1/items', '/items'].map((url) => fastify.inject(url)));

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json().code]), [[404, 'NOT_FOUND_ERROR'], [404, 'NOT_FOUND_ERROR']]);
  });

  test('a route with a key of security that no guard reads inside an async plugin makes ready() reject with the route and the key in the message', async (t) => {
    const fastify = await createApp(t);

    fastify.register(async (instance) => {
      instance.get('/items', { schema: { response: { 200: successEnvelope(createItem()) } }, security: { auth: true, roles: ['admin'] } }, readRow);
    }, { prefix: '/api/v2' });

    await assert.rejects(fastify.ready(), { message: `Route GET /api/v2/items ${unreadKeyMessage('roles')}` });
  });

  test('a route with security that is not an object with a boolean auth makes fastify.get() throw and is not registered, under /api and outside it, and one without security outside the prefixes still starts', async (t) => {
    const fastify = await createApp(t);
    const schema = { response: { 200: successEnvelope(createItem()) } };

    [true, {}, { auth: 'true' }, { auth: 1 }].forEach((security) => {
      assert.throws(
        () => fastify.get('/api/v1/items', { schema, security }, readRow),
        { name: 'Error', message: `Route GET /api/v1/items ${SECURITY_FORM_MESSAGE}` },
        inspect(security),
      );
      assert.throws(
        () => fastify.get('/items', { schema, security }, readRow),
        { name: 'Error', message: `Route GET /items ${SECURITY_FORM_MESSAGE}` },
        inspect(security),
      );
    });
    fastify.get('/plain', () => ({ isStarted: true }));
    await fastify.ready();

    const responses = await Promise.all(['/api/v1/items', '/items', '/plain'].map((url) => fastify.inject(url)));

    assert.deepEqual(responses.map((response) => response.statusCode), [404, 404, 200]);
    assert.deepEqual(responses.slice(0, 2).map((response) => response.json().code), ['NOT_FOUND_ERROR', 'NOT_FOUND_ERROR']);
    assert.deepEqual(responses[2].json(), { isStarted: true });
  });

  test('a route outside the prefixes with security that is not an object with a boolean auth inside an async plugin makes ready() reject with the route in the message', async (t) => {
    const fastify = await createApp(t);

    fastify.register(async (instance) => {
      instance.get('/items', { security: { auth: 'true' } }, readRow);
    }, { prefix: '/outside' });

    await assert.rejects(fastify.ready(), { message: `Route GET /outside/items ${SECURITY_FORM_MESSAGE}` });
  });

  test('a route with an invalid requirement inside an async plugin under /api makes ready() reject with the route in the message', async (t) => {
    const fastify = await createApp(t);

    fastify.register(async (instance) => {
      instance.get('/items', { schema: { response: { 200: successEnvelope(createItem()) } }, security: { auth: true, scopes: [] } }, readRow);
    }, { prefix: '/api/v2' });

    await assert.rejects(fastify.ready(), { message: `Route GET /api/v2/items: ${REQUIREMENT_LIST_MESSAGE}` });
  });

  test('the same route inside an async plugin under /api makes ready() reject with the route in the message', async (t) => {
    const routes = [
      [{ schema: { response: { 200: successEnvelope(createItem()) } } }, /GET \/api\/v2\/items\b.*security/],
      [{ security: PUBLIC }, /GET \/api\/v2\/items\b.*response/],
      [{ schema: { response: { 200: successEnvelope({}) } }, security: PUBLIC }, /GET \/api\/v2\/items\b.*data/],
    ];

    await Promise.all(routes.map(async ([options, reason]) => {
      const fastify = await createApp(t);

      fastify.register(async (instance) => {
        instance.get('/items', options, readRow);
      }, { prefix: '/api/v2' });

      await assert.rejects(fastify.ready(), reason);
    }));
  });

  test('a route under /api or /health whose path has a parameter its params schema does not declare makes fastify.get() throw and is not registered; one that declares it answers a malformed value with 404, and a route outside the prefixes takes any', async (t) => {
    const fastify = await createApp(t);
    const schema = { response: { 200: successEnvelope(createItem()) } };

    assert.throws(
      () => fastify.get('/api/v1/items/:id', { schema, security: PUBLIC }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items/:id ${undeclaredParameterMessage('id')}` },
    );
    assert.throws(
      () => fastify.get('/health/checks/:name', { schema, security: PUBLIC }, readRow),
      { name: 'Error', message: `Route GET /health/checks/:name ${undeclaredParameterMessage('name')}` },
    );
    assert.deepEqual(['/api/v1/items/:id', '/health/checks/:name'].map((url) => fastify.hasRoute({ method: 'GET', url })), [false, false]);

    fastify.get('/api/v1/items/:id', { schema: { ...schema, params: idParam('Item id') }, security: PUBLIC }, readRow);
    fastify.get('/items/:id', (request) => ({ id: request.params.id }));

    const [found, malformed, free] = await Promise.all([`/api/v1/items/${uuidv7()}`, '/api/v1/items/1', '/items/1'].map((url) => fastify.inject(url)));

    assert.deepEqual([found.statusCode, found.json().data], [200, FILTERED_ROW]);
    assert.deepEqual([malformed.statusCode, malformed.json().code], [404, 'NOT_FOUND_ERROR']);
    assert.deepEqual([free.statusCode, free.json()], [200, { id: '1' }]);
  });

  test('checks /health and the routes under it', async (t) => {
    const fastify = await createApp(t);

    assert.throws(() => fastify.get('/health', readRow), /GET \/health\b.*security/);
    assert.throws(() => fastify.get('/health/other', { security: PUBLIC }, readRow), /GET \/health\/other\b.*response/);

    fastify.get('/health/probe', { schema: { response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);

    const [live, health, other] = await Promise.all(['/health/probe', '/health', '/health/other'].map((url) => fastify.inject(url)));

    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json().data, FILTERED_ROW);
    assert.equal(health.statusCode, 404);
    assert.equal(other.statusCode, 404);
  });

  test('does not check a route outside the prefixes, whatever its path starts with', async (t) => {
    const fastify = await createApp(t);
    const urls = ['/', '/items', '/apiary/x', '/api-docs', '/healthz'];

    urls.forEach((url) => fastify.get(url, () => ({ url })));
    await fastify.ready();

    const responses = await Promise.all(urls.map((url) => fastify.inject(url)));

    responses.forEach((response, index) => {
      assert.equal(response.statusCode, 200, urls[index]);
      assert.deepEqual(response.json(), { url: urls[index] });
    });
  });

  test('serves a valid route under /api and filters its response by the schema', async (t) => {
    const fastify = await createApp(t);

    fastify.get('/api/v1/items/first', { schema: { response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);
    fastify.get('/api/v1/items', { schema: { response: { 200: listEnvelope(createItem()) } }, security: PUBLIC }, (request, reply) => reply.list({ data: [ROW] }));

    const [one, list] = await Promise.all(['/api/v1/items/first', '/api/v1/items'].map((url) => fastify.inject(url)));

    assert.equal(one.statusCode, 200);
    assert.deepEqual(one.json(), {
      status: 'success',
      data: FILTERED_ROW,
      meta: { requestId: one.headers['x-request-id'] },
    });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json(), {
      status: 'success',
      data: [FILTERED_ROW],
      meta: { requestId: list.headers['x-request-id'] },
    });
  });

  test('serves a valid route that an async plugin declares under /api', async (t) => {
    const fastify = await createApp(t);

    fastify.register(async (instance) => {
      instance.get('/items', { schema: { response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);
    }, { prefix: '/api/v2' });

    const response = await fastify.inject('/api/v2/items');

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().data, FILTERED_ROW);
  });

  test('serves a file route whose response declares no JSON media type', async (t) => {
    const fastify = await createApp(t);
    const response = { 200: { content: { 'text/csv': { schema: { type: 'string' } } } } };

    fastify.get('/api/v1/items/export', { schema: { response }, security: PUBLIC }, (request, reply) => reply.type('text/csv').send('id\n1\n'));

    const exported = await fastify.inject('/api/v1/items/export');

    assert.equal(exported.statusCode, 200);
    assert.equal(exported.headers['content-type'], 'text/csv');
    assert.equal(exported.body, 'id\n1\n');
  });

  test('a request string with a pattern and no maxLength makes fastify.post() throw and is not registered', async (t) => {
    const fastify = await createApp(t);

    assert.throws(
      () => fastify.post('/api/v1/items', { schema: { body: createUngatedBody(), response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow),
      { message: `Route POST /api/v1/items: "body" #/properties/code has "pattern" without "maxLength": ${TEXT_LIMIT_MESSAGE}` },
    );
    assert.throws(() => fastify.post('/items', { schema: { body: createUngatedBody() } }, readRow), /^Error: Route POST \/items: "body" #\/properties\/code/);
    assert.equal(fastify.hasRoute({ method: 'POST', url: '/api/v1/items' }), false);
    assert.equal(fastify.hasRoute({ method: 'POST', url: '/items' }), false);
  });

  test('answers a gated string over its limit with the maxLength entry alone, and one within it by the pattern', async (t) => {
    const fastify = await createApp(t);

    fastify.get('/api/v1/items', { schema: { querystring: createCodeQuery(), response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);

    const [long, wrong, valid] = await Promise.all([
      fastify.inject(`/api/v1/items?code=${LONG_CODE}`),
      fastify.inject('/api/v1/items?code=ABC'),
      fastify.inject('/api/v1/items?code=abc'),
    ]);

    assert.equal(long.statusCode, 422);
    assert.deepEqual(readErrors(long), [{ column: 'code', operator: 'maxLength', operatorValue: 5 }]);
    assert.equal(wrong.statusCode, 422);
    assert.deepEqual(readErrors(wrong), [{ column: 'code', operator: 'pattern', operatorValue: CODE_PATTERN }]);
    assert.equal(valid.statusCode, 200);
    assert.deepEqual(valid.json().data, FILTERED_ROW);
  });

  test('registers the HEAD twin of a GET route with a gated querystring, and the twin answers', async (t) => {
    const fastify = await createApp(t);

    fastify.get('/api/v1/items', { schema: { querystring: createCodeQuery(), response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);

    const [valid, long, wrong] = await Promise.all([
      fastify.inject({ method: 'HEAD', url: '/api/v1/items?code=abc' }),
      fastify.inject({ method: 'HEAD', url: `/api/v1/items?code=${LONG_CODE}` }),
      fastify.inject({ method: 'HEAD', url: '/api/v1/items?code=ABC' }),
    ]);

    assert.equal(fastify.hasRoute({ method: 'HEAD', url: '/api/v1/items' }), true);
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.body, '');
    assert.equal(long.statusCode, 422);
    assert.equal(wrong.statusCode, 422);
  });

  test('lets a json() field out whole as the free JSON of its column, and still filters the fields next to it', async (t) => {
    const fastify = await createApp(t);
    const data = {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        owner: json(),
        profile: nullable(json()),
      },
    };

    fastify.get('/api/v1/items', { schema: { response: { 200: successEnvelope(data) } }, security: PUBLIC }, (request, reply) => reply.ok({ ...ROW, profile: null }));

    const response = await fastify.inject('/api/v1/items');

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().data, { id: 1, owner: ROW.owner, profile: null });
  });

  test('registers the HEAD twin of a valid GET route', async (t) => {
    const fastify = await createApp(t);

    fastify.get('/api/v1/items', { schema: { response: { 200: successEnvelope(createItem()) } }, security: PUBLIC }, readRow);

    const response = await fastify.inject({ method: 'HEAD', url: '/api/v1/items' });

    assert.equal(response.statusCode, 200);
    assert.equal(response.body, '');
    assert.equal(fastify.hasRoute({ method: 'HEAD', url: '/api/v1/items' }), true);
  });

  test('does not mutate the schema and the security object of the caller', async (t) => {
    const fastify = await createApp(t);
    const schema = {
      querystring: { type: 'object', properties: { limit: { type: 'integer' } } },
      response: { 200: successEnvelope(createItem()) },
    };
    const security = { auth: false };
    const snapshot = structuredClone(schema);

    fastify.get('/api/v1/items', { schema, security }, readRow);
    await fastify.ready();

    assert.deepEqual(Reflect.ownKeys(schema), ['querystring', 'response']);
    assert.deepEqual(schema, snapshot);
    assert.deepEqual(security, { auth: false });
  });

  test('accepts a deep-frozen schema and a frozen security object', async (t) => {
    const fastify = await createApp(t);
    const schema = freezeDeep({
      query: { type: 'object', properties: { limit: { type: 'integer' } } },
      response: { 200: successEnvelope(createItem()) },
    });

    fastify.get('/api/v1/items', { schema, security: PUBLIC }, readRow);

    const [accepted, rejected] = await Promise.all(['/api/v1/items?limit=5', '/api/v1/items?limit=Infinity'].map((url) => fastify.inject(url)));

    assert.equal(accepted.statusCode, 200);
    assert.deepEqual(accepted.json().data, FILTERED_ROW);
    assert.equal(rejected.statusCode, 422);
    assert.equal(rejected.json().code, 'VALIDATION_ERROR');
  });

  test('takes the prefixes from config.app', async (t) => {
    const fastify = await createApp(t, { app: { apiPrefix: '/internal', healthPrefix: '/status' } });

    assert.throws(() => fastify.get('/internal/items', readRow), /GET \/internal\/items\b.*security/);
    assert.throws(() => fastify.get('/status', readRow), /GET \/status\b.*security/);

    fastify.get('/api/items', () => ({ isChecked: false }));
    fastify.get('/health', () => ({ isChecked: false }));

    const responses = await Promise.all(['/api/items', '/health'].map((url) => fastify.inject(url)));

    responses.forEach((response) => {
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { isChecked: false });
    });
  });

  test('does not build an app whose prefix could never match a route', async () => {
    await assert.rejects(buildTestApp({ app: { apiPrefix: '/api/' } }), /prefix/i);
    await assert.rejects(buildTestApp({ app: { healthPrefix: 'health' } }), /prefix/i);
  });

  // Through the private list of Fastify: no plugin of the app declares a route under a prefix to look at instead.
  test('is installed before the first plugin of the app: a route of any of them is checked', async (t) => {
    const fastify = await createApp(t);
    const [first] = fastify[symbols.kHooks].onRoute;

    assert.throws(() => first.call(fastify, { method: 'GET', url: '/api/v1/items' }), NO_SECURITY);
  });

  test('is installed before buildApp loads its own routes: Fastify gets a copy of their schema', async (t) => {
    const fastify = await createApp(t);

    await fastify.ready();

    // Fastify marks the schema object it compiles with a symbol: a mark on pingSchema itself would mean
    // that the route was declared before the hook existed, so it was neither guarded nor checked.
    assert.deepEqual(Object.getOwnPropertySymbols(pingSchema), []);
  });

  test('what the contract accepts is a filter: an undeclared field of the row does not reach the client', async (t) => {
    const total = { type: 'object', properties: { total: { type: 'integer' } } };
    const shapes = [
      createItem(),
      { type: ['object', 'null'], properties: { id: { type: 'integer' } } },
      { anyOf: [createItem(), { type: 'null' }] },
      { type: 'string' },
      { const: 'fixed' },
      { type: 'object', allOf: [createItem(), total] },
      { type: 'object', additionalProperties: false, properties: { id: { type: 'integer' }, owner: { anyOf: [createItem(), { type: 'null' }] } } },
      { type: 'object', properties: { owner: createItem() }, allOf: [createItem()] },
      { ...createItem(), if: { required: ['id'] }, then: total },
      {
        ...createItem(), if: { required: ['missing'] }, then: total, else: createItem(),
      },
      { anyOf: [createItem()], if: { required: ['id'] }, then: total },
    ];
    const bodies = await Promise.all(shapes.map((data) => requestRow(t, data)));

    bodies.forEach((body, index) => {
      assert.equal(typeof body, 'string', JSON.stringify(shapes[index]));
      assert.doesNotMatch(body, LEAK, JSON.stringify(shapes[index]));
    });
  });

  test('does not let an undeclared field out through then or else of a data schema', async (t) => {
    const openedByThen = {
      ...createItem(),
      if: { type: 'object', properties: { id: { type: 'integer' } } },
      then: { type: 'object', additionalProperties: true },
    };
    const openedByElse = {
      ...createItem(),
      if: { type: 'object', required: ['missing'] },
      then: { type: 'object' },
      else: { type: 'object', additionalProperties: true },
    };
    const bodies = await Promise.all([openedByThen, openedByElse].map((data) => requestRow(t, data)));

    bodies.forEach((body) => assert.doesNotMatch(String(body), LEAK));
  });

  test('does not let an object out through a data schema that is only an enum', async (t) => {
    const body = await requestRow(t, { enum: ['active', 'blocked'] });

    assert.doesNotMatch(String(body), LEAK);
  });

  test('does not let an undeclared field out through a schema the serializer writes with alone', async (t) => {
    const condition = { type: 'object', properties: { kind: { const: 'user' } }, required: ['kind'] };
    const shapes = [
      { if: createItem() },
      { then: createItem() },
      { if: condition, then: createItem() },
      { if: createItem(), else: createItem() },
      { anyOf: [createItem(), { type: 'null' }], patternProperties: { Hash$: {} } },
      { allOf: [createItem()], patternProperties: { '^pass': true } },
      { allOf: [{ if: createItem() }] },
      { anyOf: [{ then: createItem() }] },
    ];
    const bodies = await Promise.all(shapes.map((data) => requestRow(t, data)));

    bodies.forEach((body, index) => assert.doesNotMatch(String(body), LEAK, JSON.stringify(shapes[index])));
  });

  test('does not let a nested object out whole through the closed side of a merge', async (t) => {
    const closedItem = { ...createItem(), additionalProperties: false };
    const extension = { type: 'object', properties: { owner: createItem() } };
    const shapes = [
      { allOf: [closedItem, extension] },
      { allOf: [extension, closedItem] },
      { type: 'object', additionalProperties: false, anyOf: [extension] },
      { ...closedItem, if: { required: ['id'] }, then: extension },
      { type: 'object', additionalProperties: false, allOf: [extension, { anyOf: [createItem()] }] },
      { allOf: [{ type: 'object', properties: { owner: closedItem } }, { type: 'object', properties: { owner: extension } }] },
    ];
    const bodies = await Promise.all(shapes.map((data) => requestRow(t, data)));

    bodies.forEach((body, index) => assert.doesNotMatch(String(body), LEAK, JSON.stringify(shapes[index])));
  });

  test('does not let an undeclared field out through what is merged into the envelope', async (t) => {
    const open = { type: 'object', properties: { data: { type: 'object', additionalProperties: true } } };
    const envelope = successEnvelope(createItem());
    const responses = [
      { ...envelope, allOf: [open] },
      { ...envelope, anyOf: [open] },
      { ...envelope, if: { type: 'object' }, then: open },
    ];
    const bodies = await Promise.all(responses.map(async (response) => {
      const fastify = await createApp(t);

      try {
        fastify.get('/api/v1/items', { schema: { response: { 200: response } }, security: PUBLIC }, readRow);
      } catch {
        return null;
      }

      return (await fastify.inject('/api/v1/items')).body;
    }));

    bodies.forEach((body) => assert.doesNotMatch(String(body), LEAK));
  });
});

describe('route contract in the app: security.rateLimit', () => {
  test('a route under /api with security.rateLimit of a wrong form or with config.rateLimit written by hand makes fastify.get() throw and is not registered; one with a limit counts by it alone, and one with false is not counted at all', async (t) => {
    const fastify = await createApp(t, { rateLimit: { tiers: { ...createRateLimitConfig().tiers, guest: { max: 1, window: '1m' } } } });
    const { schema } = createRoute();

    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: { auth: false, rateLimit: { ...LIMIT, keyGenerator: readKey } } }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items: ${unreadLimitKeyMessage('keyGenerator')}` },
    );
    assert.throws(
      () => fastify.get('/api/v1/items', { schema, security: PUBLIC, config: { rateLimit: { max: 1, timeWindow: 60000 } } }, readRow),
      { name: 'Error', message: `Route GET /api/v1/items ${HAND_WRITTEN_LIMIT}` },
    );
    assert.equal(fastify.hasRoute({ method: 'GET', url: '/api/v1/items' }), false);

    fastify.get('/api/v1/items/limited', { schema, security: { auth: false, rateLimit: { max: 2, window: '1m' } } }, readRow);
    fastify.get('/api/v1/items/free', { schema, security: { auth: false, rateLimit: false } }, readRow);

    const urls = ['limited', 'limited', 'limited', 'free', 'free', 'free', 'missing'].map((name) => `/api/v1/items/${name}`);
    const responses = await mapSeries(urls, (url) => fastify.inject({ url, headers: COUNTED }));

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json().code]), [
      [200, undefined],
      [200, undefined],
      [429, 'RATE_LIMIT_ERROR'],
      [200, undefined],
      [200, undefined],
      [200, undefined],
      [404, 'NOT_FOUND_ERROR'],
    ]);
  });

  test('a route with security.rateLimit.bodyKey is held to config.app.bodyLimit, the bodyLimit of the app: it takes that one and refuses one above it', async (t) => {
    const fastify = await createApp(t);
    const { schema } = createRoute();
    const { bodyLimit } = fastify.config.app;

    assert.throws(
      () => fastify.post('/api/v1/items/above', { schema, security: BODY_KEYED, bodyLimit: bodyLimit + 1 }, readRow),
      { name: 'Error', message: `Route POST /api/v1/items/above ${BODY_KEY_LIMIT}` },
    );
    fastify.post('/api/v1/items/equal', { schema, security: BODY_KEYED, bodyLimit }, readRow);

    assert.deepEqual(['above', 'equal'].map((name) => fastify.hasRoute({ method: 'POST', url: `/api/v1/items/${name}` })), [false, true]);
  });

  test('a route with security.rateLimit of a wrong form or with config.rateLimit written by hand inside an async plugin under /api makes ready() reject with the route in the message', async (t) => {
    const { schema } = createRoute();
    const routes = [
      [{ security: { auth: false, rateLimit: { ...LIMIT, window: '0s' } } }, `Route GET /api/v2/items: ${LIMIT_COUNT_MESSAGE}`],
      [{ security: PUBLIC, config: { rateLimit: false } }, `Route GET /api/v2/items ${HAND_WRITTEN_LIMIT}`],
    ];

    await Promise.all(routes.map(async ([options, message]) => {
      const fastify = await createApp(t);

      fastify.register(async (instance) => {
        instance.get('/items', { ...options, schema }, readRow);
      }, { prefix: '/api/v2' });

      await assert.rejects(fastify.ready(), { name: 'Error', message });
    }));
  });
});

describe('route contract in the app: security.crossSiteOrigins', () => {
  test('a route under /api with security.crossSiteOrigins of a wrong form, without auth: false, on a GET or beside config.crossSiteOrigins written by hand makes fastify.route() throw and is not registered; one with a list starts, though the origin check writes that config from it', async (t) => {
    const fastify = await createApp(t);
    const { schema } = createRoute();
    const refusals = [
      ['POST', { auth: false, crossSiteOrigins: [`${PROVIDER_ORIGIN}/`] }, {}, CROSS_SITE_ORIGINS_FORM],
      ['POST', { ...CROSS_SITE, auth: true }, {}, CROSS_SITE_ORIGINS_NOT_PUBLIC],
      ['GET', CROSS_SITE, {}, CROSS_SITE_ORIGINS_METHOD],
      ['POST', CROSS_SITE, { crossSiteOrigins: [PROVIDER_ORIGIN] }, HAND_WRITTEN_ORIGINS],
    ];

    refusals.forEach(([method, security, config, reason]) => {
      assert.throws(
        () => fastify.route({
          method, url: '/api/v1/items', schema, security, config, handler: readRow,
        }),
        { name: 'Error', message: `Route ${method} /api/v1/items ${reason}` },
        reason,
      );
    });
    fastify.post('/api/v1/items/cross-site', { schema, security: CROSS_SITE }, readRow);
    await fastify.ready();

    assert.deepEqual(['GET', 'POST'].map((method) => fastify.hasRoute({ method, url: '/api/v1/items' })), [false, false]);
    assert.equal(fastify.hasRoute({ method: 'POST', url: '/api/v1/items/cross-site' }), true);
  });

  test('a route with security.crossSiteOrigins of a wrong form or beside config.crossSiteOrigins written by hand inside an async plugin under /api makes ready() reject with the route in the message', async (t) => {
    const { schema } = createRoute();
    const routes = [
      [{ security: { auth: false, crossSiteOrigins: ['http://appleid.apple.com'] } }, `Route POST /api/v2/items ${CROSS_SITE_ORIGINS_FORM}`],
      [{ security: PUBLIC, config: { crossSiteOrigins: [PROVIDER_ORIGIN] } }, `Route POST /api/v2/items ${HAND_WRITTEN_ORIGINS}`],
    ];

    await Promise.all(routes.map(async ([options, message]) => {
      const fastify = await createApp(t);

      fastify.register(async (instance) => {
        instance.post('/items', { ...options, schema }, readRow);
      }, { prefix: '/api/v2' });

      await assert.rejects(fastify.ready(), { name: 'Error', message });
    }));
  });
});
