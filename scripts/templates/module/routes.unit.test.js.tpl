import { assertRouteContract } from '#core/schema/route.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { get{{Singular}}Schema, get{{Plural}}Schema } from '#root/src/routes/v1/{{module}}/controller.js';
import use{{Singular}}Routes from '#root/src/routes/v1/{{module}}/index.js';
import { successBody } from '#root/tests/helper/app.js';
import {
  assertHeadsRefused,
  assertRefused,
  bothWays,
  buildOpenApp,
  injectAs,
  issueFor,
  listBadBodies,
  listDeclaredRoutes,
  listHeadTwins,
  OUTAGE,
  readDocumentedOperations,
  readFailureLines,
  REFUSED_CONNECTION,
  UNAUTHENTICATED,
  UNAVAILABLE,
} from '#root/tests/helper/guard.js';
import { createLogSink } from '#root/tests/helper/log.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import * as {{singular}}Schema from '#schemas/entity/{{entity}}.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const OWN = Object.freeze({ auth: true });
const PUBLIC = Object.freeze({ auth: false });

const LIST_URL = '{{url}}';
const ROW_URL = `${LIST_URL}/${uuidv7()}`;
const DOCUMENTED_ROW_URL = `${LIST_URL}/{id}`;
const LEAKS_URL = '/api/v1/leaks/{{module}}';
const MOVED_PREFIX = '/api/v2/{{module}}';

const BAD_ID = 'not-a-uuid';
const CAPITAL_ID = uuidv7().toUpperCase();
const TITLE = 'First title';
const LONG_TITLE = 'x'.repeat({{singular}}Schema.properties.title.maxLength + 1);
const BODY_FIELD = 'title';

const NOT_FOUND = Object.freeze({ statusCode: 404, code: 'NOT_FOUND_ERROR', message: 'Not found' });
const INVALID = Object.freeze({ statusCode: 422, code: 'VALIDATION_ERROR', message: 'Validation error' });
const UNCHANGED = Object.freeze({ statusCode: 409, code: 'NO_CHANGES', message: 'No changes' });

const TAGS = Object.freeze(['{{Nouns}}']);
const UNAUTHORIZED_DESCRIPTION = 'Unauthorized: AUTHENTICATION_ERROR, SESSION_REVOKED';
const UNCHANGED_DESCRIPTION = 'Conflict: NO_CHANGES';
const FIELDS = Object.freeze(['id', 'title', 'createdAt', 'updatedAt']);
const ID_PARAMETERS = freezeDeep([['path', 'id', true]]);

const REQUESTS = freezeDeep([
  ['GET /', { method: 'GET', url: LIST_URL }],
  ['GET /:id', { method: 'GET', url: ROW_URL }],
  ['POST /', { method: 'POST', url: LIST_URL, payload: { title: TITLE } }],
  ['PATCH /:id', { method: 'PATCH', url: ROW_URL, payload: { title: TITLE } }],
  ['DELETE /:id', { method: 'DELETE', url: ROW_URL }],
]);

// The root of the prefix is served with the slash too: a guard that missed that spelling would leave it open.
const SLASH_REQUESTS = freezeDeep([
  ['GET / with a slash', { method: 'GET', url: `${LIST_URL}/` }],
  ['POST / with a slash', { method: 'POST', url: `${LIST_URL}/`, payload: { title: TITLE } }],
]);

const HEAD_REQUESTS = freezeDeep(listHeadTwins([...REQUESTS, ...SLASH_REQUESTS]));

// Refused by the schema of the route or by buildPatch() of the service, short of the database.
const WRONG_REQUESTS = freezeDeep([
  ['GET / of an order it does not know', { url: `${LIST_URL}?sort=oldest` }, INVALID],
  ['GET /:id of no UUID', { url: `${LIST_URL}/${BAD_ID}` }, NOT_FOUND],
  ['GET /:id of a UUID in capitals', { url: `${LIST_URL}/${CAPITAL_ID}` }, NOT_FOUND],
  ['POST / without a title', { method: 'POST', url: LIST_URL, payload: {} }, INVALID],
  ['POST / of an empty title', { method: 'POST', url: LIST_URL, payload: { title: '' } }, INVALID],
  ['POST / of a title longer than its column', { method: 'POST', url: LIST_URL, payload: { title: LONG_TITLE } }, INVALID],
  ['PATCH /:id of no UUID', { method: 'PATCH', url: `${LIST_URL}/${BAD_ID}`, payload: { title: TITLE } }, NOT_FOUND],
  ['PATCH /:id of a null title', { method: 'PATCH', url: ROW_URL, payload: { title: null } }, INVALID],
  ['PATCH /:id of nothing', { method: 'PATCH', url: ROW_URL, payload: {} }, UNCHANGED],
  ['DELETE /:id of no UUID', { method: 'DELETE', url: `${LIST_URL}/${BAD_ID}` }, NOT_FOUND],
]);

const LEAKED_FIELDS = freezeDeep({ userId: uuidv7(), secret: 'row-secret' });

function readParameters(parameters = []) {
  return parameters.map((parameter) => [parameter.in, parameter.name, parameter.required]);
}

describe('routes of {{nouns}}: who may call them', () => {
  test('each has the method, the path and the security of its contract, and a GET a HEAD twin of its security: every route takes any signed-in user, and no scope', async (t) => {
    const routes = await listDeclaredRoutes(await buildDownApp(t), use{{Singular}}Routes, MOVED_PREFIX);

    assert.deepEqual(routes.filter(({ method }) => method !== 'HEAD').map(({ method, url, security }) => [method, url, security]), [
      ['GET', MOVED_PREFIX, OWN],
      ['GET', `${MOVED_PREFIX}/:id`, OWN],
      ['POST', MOVED_PREFIX, OWN],
      ['PATCH', `${MOVED_PREFIX}/:id`, OWN],
      ['DELETE', `${MOVED_PREFIX}/:id`, OWN],
    ]);
    assert.deepEqual(routes.filter(({ method }) => method === 'HEAD').map(({ url, security }) => [url, security]), [
      [MOVED_PREFIX, OWN],
      [`${MOVED_PREFIX}/`, OWN],
      [`${MOVED_PREFIX}/:id`, OWN],
    ]);
    routes.forEach((route) => assert.doesNotThrow(() => assertRouteContract(route)));
  });

  test('a guest gets 401 that names the Bearer scheme from every one, before a body over bodyLimit, invalid JSON, a wrong id, a wrong query or a wrong body is looked at', async (t) => {
    const fastify = await buildDownApp(t);
    const requests = [...REQUESTS, ...SLASH_REQUESTS, ...listBadBodies(fastify, REQUESTS, BODY_FIELD), ...WRONG_REQUESTS];
    const responses = await Promise.all(requests.map(([, request]) => fastify.inject(request)));
    const heads = await Promise.all(HEAD_REQUESTS.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, UNAUTHENTICATED, requests.map(([name]) => name));
    assertHeadsRefused(heads, UNAUTHENTICATED, HEAD_REQUESTS.map(([name]) => name));
  });
});

describe('routes of {{nouns}} with a service down', () => {
  test('with Redis and the database down, every route answers a valid token 503 with Retry-After', async (t) => {
    const fastify = await buildDownApp(t);
    const responses = await injectAs(fastify, issueFor(fastify), REQUESTS);

    assertRefused(responses, UNAVAILABLE, REQUESTS.map(([name]) => name));
  });

  test('with Redis alive and the database down, a token of no scope passes the guard of every route: each reaches the database and answers the 500 of its outage', async (t) => {
    const sink = createLogSink();
    const fastify = await buildOpenApp(t, { logger: { level: 'error', stream: sink.stream } });
    const responses = await injectAs(fastify, issueFor(fastify), REQUESTS);

    assertRefused(responses, OUTAGE, REQUESTS.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), REQUESTS.map(() => [REFUSED_CONNECTION]));
  });

  test('an id that is not a UUID in lower case is 404, an order it does not know and a body against the schema 422, and a change that names nothing 409 NO_CHANGES, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t);
    const responses = await injectAs(fastify, issueFor(fastify), WRONG_REQUESTS);

    assert.deepEqual(
      responses.map((response, index) => [WRONG_REQUESTS[index][0], response.statusCode, response.json().code]),
      WRONG_REQUESTS.map(([name, , refusal]) => [name, refusal.statusCode, refusal.code]),
    );
  });
});

describe('routes of {{nouns}}: what they say', () => {
  test('in dev mode the spec documents each under its tag, for the cookie and the Bearer header with no role, with 401, the query of the list, the id in the path of one, a 409 NO_CHANGES on a change alone, the title a create requires, and the four fields of a row in its answer and in the list', async (t) => {
    const operations = await readDocumentedOperations(t, LIST_URL);
    const byName = Object.fromEntries(operations);
    const listed = byName[`GET ${LIST_URL}`];
    const created = byName[`POST ${LIST_URL}`];

    assert.deepEqual(operations.map(([name, { parameters }]) => [name, readParameters(parameters)]), [
      [`GET ${LIST_URL}`, [['query', 'title', false], ['query', 'sort', false], ['query', 'limit', false], ['query', 'offset', false]]],
      [`POST ${LIST_URL}`, []],
      [`GET ${DOCUMENTED_ROW_URL}`, ID_PARAMETERS],
      [`PATCH ${DOCUMENTED_ROW_URL}`, ID_PARAMETERS],
      [`DELETE ${DOCUMENTED_ROW_URL}`, ID_PARAMETERS],
    ]);
    operations.forEach(([, operation]) => {
      assert.deepEqual(operation.tags, TAGS);
      assert.deepEqual(operation.security, bothWays([]));
      assert.equal(operation.responses['401'].description, UNAUTHORIZED_DESCRIPTION);
    });
    assert.deepEqual(
      operations.filter(([, { responses }]) => Object.hasOwn(responses, '409')).map(([name, { responses }]) => [name, responses['409'].description]),
      [[`PATCH ${DOCUMENTED_ROW_URL}`, UNCHANGED_DESCRIPTION]],
    );
    assert.deepEqual(created.requestBody.content[MEDIA_TYPE.JSON].schema.required, [BODY_FIELD]);
    assert.deepEqual(Object.keys(created.responses['201'].content[MEDIA_TYPE.JSON].schema.properties.data.properties), FIELDS);
    assert.deepEqual(Object.keys(listed.responses['200'].content[MEDIA_TYPE.JSON].schema.properties.data.items.properties), FIELDS);
    assert.deepEqual(Object.keys({{singular}}Schema.properties), FIELDS);
  });

  test('what a handler would hand out by mistake never reaches the body: one row and a row of the list are the fields of a row, without its owner', async (t) => {
    const fastify = await buildDownApp(t);
    const { example } = {{singular}}Schema;

    fastify.get(`${LEAKS_URL}/:id`, { schema: get{{Singular}}Schema, security: PUBLIC }, (request, reply) => reply.ok({ ...example, ...LEAKED_FIELDS }));
    fastify.get(LEAKS_URL, { schema: get{{Plural}}Schema, security: PUBLIC }, (request, reply) => reply.list({ data: [{ ...example, ...LEAKED_FIELDS }] }));

    const [one, listed] = await Promise.all([fastify.inject(`${LEAKS_URL}/${example.id}`), fastify.inject(LEAKS_URL)]);

    assert.deepEqual(one.json(), successBody(one, example));
    assert.deepEqual(listed.json(), successBody(listed, [example]));
  });
});
