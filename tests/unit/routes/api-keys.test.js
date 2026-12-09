import { assertRouteContract } from '#core/schema/route.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import useApiKeyRoutes from '#root/src/routes/v1/api-keys/index.js';
import { createKeyText, toKeyBearer } from '#root/tests/helper/api-key.js';
import { describeStatusCodes } from '#root/tests/helper/error.js';
import {
  assertRefused,
  bothWays,
  buildOpenApp,
  injectAs,
  issueFor,
  listDeclaredRoutes,
  OUTAGE,
  readDocumentedOperations,
  UNAUTHENTICATED,
} from '#root/tests/helper/guard.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const API_KEYS_URL = '/api/v1/api-keys';
const DOCUMENTED_KEY_URL = `${API_KEYS_URL}/{id}`;
const MOVED_PREFIX = '/api/v2/api-keys';

const OWN = Object.freeze({ auth: true });

const REQUESTS = freezeDeep([
  ['GET /', { method: 'GET', url: API_KEYS_URL }],
  ['POST /', { method: 'POST', url: API_KEYS_URL, payload: { name: 'Nightly import', scopes: ['users:read'] } }],
  ['DELETE /:id', { method: 'DELETE', url: `${API_KEYS_URL}/${uuidv7()}` }],
]);

describe('routes of API keys: who may call them', () => {
  test('each has the method, the path and the security of its contract: one\'s own keys take any signed-in user, a create the limit of a sign-in, and none takes an API key', async (t) => {
    const fastify = await buildDownApp(t);
    const routes = await listDeclaredRoutes(fastify, useApiKeyRoutes, MOVED_PREFIX);

    assert.deepEqual(routes.filter(({ method }) => method !== 'HEAD').map(({ method, url, security }) => [method, url, security]), [
      ['GET', MOVED_PREFIX, OWN],
      ['POST', MOVED_PREFIX, { auth: true, rateLimit: fastify.config.rateLimit.routes.auth }],
      ['DELETE', `${MOVED_PREFIX}/:id`, OWN],
    ]);
    routes.forEach((route) => assert.doesNotThrow(() => assertRouteContract(route)));
  });

  test('a guest gets 401 that names the Bearer scheme from every one', async (t) => {
    const fastify = await buildDownApp(t);
    const responses = await Promise.all(REQUESTS.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, UNAUTHENTICATED, REQUESTS.map(([name]) => name));
  });

  test('an API key gets the 401 of a token nobody can use from every one, without a question to the database: a key never lists, makes or ends keys', async (t) => {
    const fastify = await buildOpenApp(t);
    const responses = await injectAs(fastify, { headers: toKeyBearer(createKeyText()) }, REQUESTS);

    assertRefused(responses, UNAUTHENTICATED, REQUESTS.map(([name]) => name));
  });

  test('a signed-in user needs no scope: with the database down a token with none passes the guard as far as the database, and the route fails there', async (t) => {
    const fastify = await buildOpenApp(t);
    const responses = await injectAs(fastify, issueFor(fastify, []), REQUESTS);

    assertRefused(responses, OUTAGE, REQUESTS.map(([name]) => name));
  });
});

describe('routes of API keys: what they say', () => {
  test('in dev mode the spec documents each under the tag API keys, by a token alone, with 401, the create with its body, its answer with the key and its 409 API_KEY_LIMIT, and no answer that tells the key but that one', async (t) => {
    const operations = Object.fromEntries(await readDocumentedOperations(t, API_KEYS_URL));
    const created = operations[`POST ${API_KEYS_URL}`];
    const listed = operations[`GET ${API_KEYS_URL}`];

    assert.deepEqual(Object.keys(operations), [`GET ${API_KEYS_URL}`, `POST ${API_KEYS_URL}`, `DELETE ${DOCUMENTED_KEY_URL}`]);
    Object.values(operations).forEach((operation) => {
      assert.deepEqual(operation.tags, ['API keys']);
      assert.deepEqual(operation.security, bothWays([]));
      assert.equal(operation.responses['401'].description, describeStatusCodes(HTTP_STATUS.UNAUTHORIZED));
    });
    assert.deepEqual(created.requestBody.content[MEDIA_TYPE.JSON].schema.required, ['name', 'scopes']);
    assert.deepEqual(Object.keys(created.responses['201'].content[MEDIA_TYPE.JSON].schema.properties.data.properties), ['id', 'name', 'scopes', 'key', 'lastUsedAt', 'createdAt']);
    assert.equal(created.responses['409'].description, 'Conflict: API_KEY_LIMIT');
    assert.deepEqual(Object.keys(listed.responses['200'].content[MEDIA_TYPE.JSON].schema.properties.data.items.properties), ['id', 'name', 'scopes', 'lastUsedAt', 'createdAt']);
    assert.deepEqual(Object.keys(operations[`DELETE ${DOCUMENTED_KEY_URL}`].responses).includes('409'), false);
  });
});
