import { MODE } from '#config/env.js';
import { DbError } from '#core/db/error.js';
import { createFailureEnvelope, describeFailure, logFailure } from '#core/error/handler.js';
import { AppError } from '#core/error/index.js';
import { createLogger } from '#core/logger/index.js';
import { addFiniteGuards } from '#core/schema/finite.js';
import { gateExpensiveKeywords } from '#core/schema/gate.js';
import { buildValidator } from '#core/schema/validator.js';
import { DB_ERROR_KIND } from '#enums/db-error-kind.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { buildTestApp, readRequestId } from '#root/tests/helper/app.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, LOG_LEVEL } from '#root/tests/helper/log.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ITEMS_URL = '/items';
const REQUEST_FAILED_MESSAGE = 'Request failed';
const INVALID_DATA_MESSAGE = 'The data of a message is not valid';
const HANDLER_FAILED_TEXT = 'A message handler failed';
const SECRET_VALUE = 'anna@example.com';

const BODY_SCHEMA = Object.freeze({
  type: 'object',
  required: ['name'],
  properties: {
    name: { type: 'string', maxLength: 10 },
    email: { type: 'string', format: 'email', maxLength: 254 },
    age: { type: 'integer', minimum: 18 },
  },
});

const INVALID_BODY = Object.freeze({ email: 'anna-at-example', age: 7 });

const TAKEN_NAME = Object.freeze({
  column: 'name',
  columnValue: 'Anna',
  operator: 'taken',
  operatorValue: null,
});

// The errors routes throw, made anew for each app: the same instance is thrown over HTTP and described by hand.
const THROWN_ERRORS = Object.freeze([
  () => new DbError("Duplicate entry '***' for key 'uq_users_email'", { kind: DB_ERROR_KIND.UNIQUE, constraint: 'uq_users_email' }),
  () => new AppError(ERROR_CODE.RATE_LIMIT_ERROR, { data: { waitMs: 3000 }, headers: { 'retry-after': '3' } }),
  () => new AppError(ERROR_CODE.VALIDATION_ERROR, { validation: [TAKEN_NAME] }),
  () => new Error(`The value "${SECRET_VALUE}" cannot be converted`),
]);

// As a socket meets data its message schema refuses: the JSON validator of the app, the schema prepared as a route's.
function createDataError(data) {
  const validate = buildValidator()({ schema: addFiniteGuards(gateExpensiveKeywords(BODY_SCHEMA)) });

  assert.equal(validate(data), false);

  return Object.assign(new Error(INVALID_DATA_MESSAGE), { validation: validate.errors, validationContext: 'body' });
}

function toJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function failurePath(index) {
  return `/failures/${index}`;
}

async function answerOverHttp(t, mode) {
  const fastify = await buildTestApp({ env: { APP_MODE: mode } });
  const errors = THROWN_ERRORS.map((createError) => createError());

  t.after(() => fastify.close());
  fastify.post(ITEMS_URL, { schema: { body: BODY_SCHEMA } }, async () => ({ isSaved: true }));
  errors.forEach((error, index) => fastify.post(failurePath(index), async () => {
    throw error;
  }));

  const urls = [ITEMS_URL, ...errors.map((error, index) => failurePath(index))];
  const responses = await Promise.all(urls.map((url) => fastify.inject({ method: 'POST', url, payload: INVALID_BODY })));

  return { fastify, errors: [createDataError(INVALID_BODY), ...errors], responses };
}

describe('describeFailure and createFailureEnvelope', () => {
  test('give the body HTTP answers the same failure with, from a request that is only the server and the body: data its schema refuses, a duplicate, an AppError, a foreign error, in every mode', async (t) => {
    const answers = await Promise.all([MODE.PROD, MODE.DEV].map((mode) => answerOverHttp(t, mode)));

    answers.forEach(({ fastify, errors, responses }) => {
      const expected = errors.map((error, index) => {
        const failure = describeFailure(error, { server: fastify, body: INVALID_BODY }, fastify.config.app);

        return toJson(createFailureEnvelope(failure, readRequestId(responses[index])));
      });

      assert.deepEqual(responses.map((response) => response.statusCode), [422, 422, 429, 422, 500]);
      assert.deepEqual(responses.map((response) => response.json()), expected);
    });
  });
});

describe('createFailureEnvelope', () => {
  test('keeps of a failure what its body carries: the status, the log level and the headers stay out, and without a request id so does meta', () => {
    const requestId = uuidv7();
    const failure = {
      code: ERROR_CODE.RATE_LIMIT_ERROR,
      statusCode: 429,
      logLevel: 'warn',
      message: 'Rate limit exceeded',
      headers: { 'retry-after': '3' },
      data: { waitMs: 3000 },
      stack: 'Error: at the top',
    };
    const body = {
      status: 'error',
      code: ERROR_CODE.RATE_LIMIT_ERROR,
      message: 'Rate limit exceeded',
      data: { waitMs: 3000 },
    };

    assert.deepEqual(createFailureEnvelope(failure, requestId), { ...body, meta: { requestId, stack: 'Error: at the top' } });
    assert.deepEqual(createFailureEnvelope({ ...failure, stack: undefined }), body);
  });

  test('refuses what no failure is: without a code of the catalog the envelope would be a success', () => {
    [undefined, null, {}, { code: 'NOPE' }, { code: 'constructor' }].forEach((failure) => {
      assert.throws(() => createFailureEnvelope(failure, uuidv7()), { name: 'TypeError', message: /^createFailureEnvelope\(failure, requestId\) requires/ });
    });
  });
});

describe('logFailure', () => {
  test('writes one line "Request failed" at the level of the failure to the log it is handed: of each entry the column and the rule, never the value', () => {
    const sink = createLogSink();
    const request = { log: createLogger({ level: 'info', stream: sink.stream }) };
    const appConfig = createTestConfig({ env: { APP_MODE: MODE.DEV } }).app;
    const errors = [createDataError(INVALID_BODY), new Error(HANDLER_FAILED_TEXT)];

    errors.forEach((error) => logFailure(error, describeFailure(error, { body: INVALID_BODY }, appConfig), request));

    assert.deepEqual(sink.lines.map((line) => [line.level, line.msg, line.err.message, line.validation]), [
      [LOG_LEVEL.WARN, REQUEST_FAILED_MESSAGE, INVALID_DATA_MESSAGE, [
        { column: 'name', operator: 'required', operatorValue: null },
        { column: 'email', operator: 'format', operatorValue: 'email' },
        { column: 'age', operator: 'minimum', operatorValue: 18 },
      ]],
      [LOG_LEVEL.ERROR, REQUEST_FAILED_MESSAGE, HANDLER_FAILED_TEXT, undefined],
    ]);
    assert.equal(JSON.stringify(sink.lines).includes(INVALID_BODY.email), false);
  });
});
