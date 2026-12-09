import { HTTP_STATUS } from '#enums/http-status.js';
import {
  SCOPE,
  SCOPE_ACTION_CODES,
  SCOPE_ALL,
  SCOPE_WILDCARD,
} from '#enums/scope.js';
import { KEY_REGEXP } from '#root/tests/helper/api-key.js';
import { buildTestApp } from '#root/tests/helper/app.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { UNKNOWN_SCOPE } from '#root/tests/helper/session.js';
import * as apiKeySchema from '#schemas/entity/api-key.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { example, properties } = apiKeySchema;

const FIELDS = Object.freeze(['id', 'name', 'scopes', 'key', 'lastUsedAt', 'createdAt']);
const COSTLY_KEYWORDS = Object.freeze(['pattern', 'format']);
const NAME_COLUMN_LENGTH = 100;

async function validate(t, payloads) {
  const fastify = await buildTestApp({ env: { ...REDIS_DOWN_ENV, ...(await createDownEnv()) } });

  t.after(() => fastify.close());
  fastify.post('/api-key', {
    schema: {
      body: {
        type: 'object', required: FIELDS, additionalProperties: false, properties,
      },
    },
  }, (request) => request.body);

  return Promise.all(payloads.map((payload) => fastify.inject({ method: 'POST', url: '/api-key', payload })));
}

function readFailures(response) {
  return response.json().validation.map(({ column, operator }) => [column, operator]);
}

describe('the entity schema of an API key', () => {
  test('is frozen to its leaves, and exports its fields and an example, nothing to filter, to sort or to report a duplicate by', () => {
    assert.deepEqual([isDeepFrozen(properties), isDeepFrozen(example)], [true, true]);
    assert.deepEqual(Object.keys(apiKeySchema), ['example', 'properties']);
  });

  test('has no field for the hash of the key and for its user, and tells the key itself as text', () => {
    assert.deepEqual(Object.keys(properties), FIELDS);
    assert.deepEqual(properties.key.type, 'string');
    assert.match(example.key, KEY_REGEXP);
  });

  test('takes as scopes one to all the actions of the catalog, each once, never a wildcard of a resource nor "*", and gives a maxLength to every field with a pattern or a format', () => {
    const { scopes } = properties;
    const costly = Object.entries(properties).filter(([, field]) => COSTLY_KEYWORDS.some((keyword) => field[keyword] !== undefined));

    assert.deepEqual(scopes.items.enum, SCOPE_ACTION_CODES);
    assert.deepEqual(scopes.items.enum.filter((code) => code.endsWith(SCOPE_WILDCARD) || code === SCOPE_ALL), []);
    assert.deepEqual([scopes.minItems, scopes.maxItems, scopes.uniqueItems], [1, SCOPE_ACTION_CODES.length, true]);
    assert.deepEqual(costly.map(([key]) => key), ['id', 'lastUsedAt', 'createdAt']);
    assert.ok(costly.every(([, field]) => Number.isSafeInteger(field.maxLength)));
  });

  test('gives an example of every field, in their order, that its own properties let through the validator of the app, and lets through a key never used and one with every action', async (t) => {
    const payloads = [example, { ...example, scopes: [...SCOPE_ACTION_CODES], lastUsedAt: '2026-12-02T08:00:00.000Z' }];
    const responses = await validate(t, payloads);

    assert.deepEqual(Object.keys(example), FIELDS);
    assert.deepEqual(responses.map((response) => response.statusCode), [HTTP_STATUS.OK, HTTP_STATUS.OK]);
    assert.deepEqual(responses.map((response) => response.json()), payloads);
  });

  test('refuses a name that is empty or longer than its column, no scope, a wildcard of a resource, full access, a code the catalog does not have and one given twice', async (t) => {
    const responses = await validate(t, [
      { ...example, name: '' },
      { ...example, name: 'a'.repeat(NAME_COLUMN_LENGTH + 1) },
      { ...example, scopes: [] },
      { ...example, scopes: [SCOPE.USERS_ALL] },
      { ...example, scopes: [SCOPE_ALL] },
      { ...example, scopes: [UNKNOWN_SCOPE] },
      { ...example, scopes: [SCOPE.USERS_READ, SCOPE.USERS_READ] },
    ]);

    assert.deepEqual(responses.map((response) => readFailures(response)), [
      [['name', 'minLength']],
      [['name', 'maxLength']],
      [['scopes', 'minItems']],
      [['scopes.0', 'enum']],
      [['scopes.0', 'enum']],
      [['scopes.0', 'enum']],
      [['scopes', 'uniqueItems']],
    ]);
  });
});
