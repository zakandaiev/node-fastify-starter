import { RAW_BODY, useFormParser, withBodyMediaType } from '#core/schema/form.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { buildTestApp, errorBody } from '#root/tests/helper/app.js';
import { freezeDeep } from '#utils/object.js';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const FORM_URL = '/form-probe/form';
const KEPT_FORM_URL = '/form-probe/kept/form';
const KEPT_JSON_URL = '/form-probe/kept/json';
const JSON_URL = '/form-probe/json';

const FORM_HEADERS = Object.freeze({ [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED });
const TEXT_HEADERS = Object.freeze({ [HEADER.CONTENT_TYPE]: 'text/plain' });
const JSON_BODY = Object.freeze({ name: 'Anna' });

const USER_JSON = JSON.stringify({ name: { firstName: 'Anna', lastName: 'Kovalenko' }, email: 'anna@example.com' });

// What the page of Apple posts to a callback, with a number and a name given twice beside it.
const FORM_PAIRS = Object.freeze([
  ['code', 'c0de.4x-9'],
  ['state', 'st4te_1'],
  ['user', USER_JSON],
  ['count', '3'],
  ['tag', 'a b'],
  ['tag', '100%'],
]);
const FORM_TEXT = new URLSearchParams(FORM_PAIRS).toString();
const FORM_PARAMS = Object.freeze({
  code: 'c0de.4x-9',
  state: 'st4te_1',
  user: USER_JSON,
  count: 3,
  tag: ['a b', '100%'],
});

const FORM_SCHEMA = freezeDeep({
  body: {
    type: 'object',
    required: ['code'],
    properties: {
      code: { type: 'string', maxLength: 64 },
      count: { type: 'integer' },
    },
  },
});
const QUERY = freezeDeep({ type: 'object', properties: { lang: { type: 'string', maxLength: 8 } } });
const RESPONSE = freezeDeep({ 204: { type: 'null' } });

// Two scopes with a parser, one of them keeping the text of a form, and a JSON route of the app outside both.
async function buildFormApp(t) {
  const fastify = await buildTestApp();
  const received = [];
  const schema = withBodyMediaType(FORM_SCHEMA, MEDIA_TYPE.FORM_URLENCODED);

  t.after(() => fastify.close());

  // By its name, as the provider that checks a signature over the text reads it.
  function echo(request) {
    received.push(request.url);

    return { params: request.body, rawBody: request.rawBody };
  }

  await fastify.register(async (scope) => {
    useFormParser(scope);
    scope.post(FORM_URL, { schema }, echo);
  });
  await fastify.register(async (scope) => {
    useFormParser(scope, { isRawKept: true });
    scope.post(KEPT_FORM_URL, { schema }, echo);
    scope.post(KEPT_JSON_URL, echo);
  });
  fastify.post(JSON_URL, echo);

  return { fastify, received };
}

function postForm(fastify, url, payload = FORM_TEXT) {
  return fastify.inject({
    method: 'POST',
    url,
    headers: FORM_HEADERS,
    payload,
  });
}

describe('useFormParser', () => {
  test('gives the instance it is given a parser of application/x-www-form-urlencoded and returns that instance, and decorates its requests with rawBody only with isRawKept', (t) => {
    const plain = Fastify();
    const kept = Fastify();

    t.after(() => Promise.all([plain.close(), kept.close()]));

    assert.equal(useFormParser(plain), plain);
    assert.equal(useFormParser(kept, { isRawKept: true }), kept);
    assert.deepEqual(
      [plain, kept].map((fastify) => [fastify.hasContentTypeParser(MEDIA_TYPE.FORM_URLENCODED), fastify.hasRequestDecorator(RAW_BODY)]),
      [[true, false], [true, true]],
    );
  });

  test('a scope with the parser reads a form as Fastify reads a query, a name given twice as the list of its values, + as a space and an escape as its character, and its route coerces the params by its schema; without isRawKept the text of the form is kept nowhere', async (t) => {
    const { fastify, received } = await buildFormApp(t);
    const response = await postForm(fastify, FORM_URL);

    assert.deepEqual([response.statusCode, response.json()], [200, { params: FORM_PARAMS }]);
    assert.deepEqual(received, [FORM_URL]);
  });

  test('with isRawKept keeps in request.rawBody the text of a form as it was sent, beside its params, and leaves it null on a request of that scope that carries no form', async (t) => {
    const { fastify } = await buildFormApp(t);
    const [form, json] = await Promise.all([
      postForm(fastify, KEPT_FORM_URL),
      fastify.inject({ method: 'POST', url: KEPT_JSON_URL, payload: JSON_BODY }),
    ]);

    assert.deepEqual([form.statusCode, form.json()], [200, { params: FORM_PARAMS, rawBody: FORM_TEXT }]);
    assert.deepEqual([json.statusCode, json.json()], [200, { params: JSON_BODY, rawBody: null }]);
  });

  test('leaves a route of the app outside its scope as it was: JSON is read there, and a form is 415 UNSUPPORTED_MEDIA_TYPE_ERROR before the handler', async (t) => {
    const { fastify, received } = await buildFormApp(t);
    const [json, form] = await Promise.all([
      fastify.inject({ method: 'POST', url: JSON_URL, payload: JSON_BODY }),
      postForm(fastify, JSON_URL),
    ]);

    assert.deepEqual([json.statusCode, json.json()], [200, { params: JSON_BODY }]);
    assert.equal(form.statusCode, 415);
    assert.deepEqual(form.json(), errorBody(form, 'UNSUPPORTED_MEDIA_TYPE_ERROR', 'Unsupported media type'));
    assert.deepEqual(received, [JSON_URL]);
  });
});

describe('withBodyMediaType', () => {
  test('puts the body of a built schema under the one media type it names, keeps every other part as it was, and changes nothing of the schema it is given', () => {
    const schema = freezeDeep({ querystring: QUERY, body: FORM_SCHEMA.body, response: RESPONSE });
    const result = withBodyMediaType(schema, MEDIA_TYPE.FORM_URLENCODED);

    assert.deepEqual(result, {
      querystring: QUERY,
      body: { content: { [MEDIA_TYPE.FORM_URLENCODED]: { schema: FORM_SCHEMA.body } } },
      response: RESPONSE,
    });
    assert.equal(result.body.content[MEDIA_TYPE.FORM_URLENCODED].schema, schema.body);
    assert.equal(result.response, schema.response);
    assert.deepEqual(withBodyMediaType(schema, MEDIA_TYPE.JSON).body, { content: { [MEDIA_TYPE.JSON]: { schema: schema.body } } });
  });

  test('gives a route that answers 415 UNSUPPORTED_MEDIA_TYPE_ERROR to a body of another media type, JSON and plain text among them, and to a request without a body, and 422 to a form its schema refuses, before the handler', async (t) => {
    const { fastify, received } = await buildFormApp(t);
    const [json, text, empty, invalid] = await Promise.all([
      fastify.inject({ method: 'POST', url: FORM_URL, payload: { code: 'c0de' } }),
      fastify.inject({
        method: 'POST', url: FORM_URL, headers: TEXT_HEADERS, payload: FORM_TEXT,
      }),
      fastify.inject({ method: 'POST', url: FORM_URL }),
      postForm(fastify, FORM_URL, 'code=c0de&count=many'),
    ]);

    assert.deepEqual([json, text, empty, invalid].map((response) => [response.statusCode, response.json().code]), [
      [415, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      [415, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      [415, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      [422, 'VALIDATION_ERROR'],
    ]);
    assert.deepEqual(invalid.json().validation.map(({ column, operator }) => ({ column, operator })), [{ column: 'count', operator: 'type' }]);
    assert.deepEqual(received, []);
  });
});
