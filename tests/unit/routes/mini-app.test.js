import { SCHEMA_LIMITS } from '#config/schema.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { TELEGRAM_TEST_ENV } from '#root/tests/helper/alert.js';
import { errorBody, readRequestId } from '#root/tests/helper/app.js';
import {
  assertRefused,
  DEV_ENV,
  readSpec,
  UNAUTHENTICATED,
} from '#root/tests/helper/guard.js';
import {
  createLogSink,
  findLogLines,
  forgetLines,
  LOG_LEVEL,
} from '#root/tests/helper/log.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import { signInitData, TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { convertStringToSeconds, nowUtc, toUnixSeconds } from '#utils/date.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const MINI_APP_URL = '/api/v1/auth/telegram/mini-app';
const INIT_DATA_FIELD = 'initData';
const HASH_FIELD = 'hash';
const TEXT_TYPE = 'text/plain';

const REQUEST_FAILED_MESSAGE = 'Request failed';

// inject() comes from loopback, which the limiter never counts: a proxy that names a client makes it count.
const CLIENT = '203.0.113.7';

const ANNA = Object.freeze({ id: 5301947663, first_name: 'Anna', last_name: 'Koval' });

const STALE_FACTOR = 2;
const FILLER = 'x';

// initData is no token of the app: its refusal asks for no Bearer token.
const REFUSED_INIT_DATA = Object.freeze({ ...UNAUTHENTICATED, challenge: undefined });

async function buildApp(t, { env = TELEGRAM_BOT_ENV, ...sections } = {}) {
  const sink = createLogSink();
  const fastify = await buildDownApp(t, { ...sections, env, logger: { level: 'info', stream: sink.stream } });

  return { fastify, sink: forgetLines(sink) };
}

function postMiniApp(fastify, request = {}) {
  return fastify.inject({ method: 'POST', url: MINI_APP_URL, ...request });
}

function withInitData(initData) {
  return { payload: { [INIT_DATA_FIELD]: initData } };
}

function readHash(initData) {
  return new URLSearchParams(initData).get(HASH_FIELD);
}

function readFailureLines(sink, response) {
  return findLogLines(sink, REQUEST_FAILED_MESSAGE).filter((line) => line.requestId === readRequestId(response));
}

function findLeaks(sink, initDataList) {
  const text = JSON.stringify(sink.lines);

  return initDataList.flatMap((initData) => [initData, readHash(initData)]).filter((value) => text.includes(value));
}

describe('POST /api/v1/auth/telegram/mini-app: where it is', () => {
  test('is the 404 of an unknown path without the bot, and with the bot while config.oauth.miniApp is null', async (t) => {
    const apps = await Promise.all([
      buildApp(t, { env: {} }),
      buildApp(t, { oauth: { miniApp: null } }),
    ]);
    const responses = await Promise.all(apps.map(({ fastify }) => postMiniApp(fastify, withInitData(signInitData({ user: ANNA })))));

    assert.deepEqual(apps.map(({ fastify }) => fastify.hasRoute({ method: 'POST', url: MINI_APP_URL })), [false, false]);
    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json(), response.headers[HEADER.SET_COOKIE]]),
      responses.map((response) => [404, errorBody(response, 'NOT_FOUND_ERROR', 'Not found'), undefined]),
    );
  });

  test('is in the docs of dev mode while the bot is set, by a body of initData alone, required and of 1 to SCHEMA_LIMITS.initDataMaxLength characters, and is not there without the bot', async (t) => {
    const apps = await Promise.all([
      buildApp(t, { env: { ...DEV_ENV, ...TELEGRAM_BOT_ENV } }),
      buildApp(t, { env: DEV_ENV }),
    ]);
    const responses = await Promise.all(apps.map(({ fastify }) => readSpec(fastify)));
    const [withBot, withoutBot] = responses.map((response) => response.json().paths);
    const { schema } = withBot[MINI_APP_URL].post.requestBody.content[MEDIA_TYPE.JSON];

    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
    assert.deepEqual(Object.keys(withBot[MINI_APP_URL]), ['post']);
    assert.deepEqual([Object.keys(schema.properties), schema.required], [[INIT_DATA_FIELD], [INIT_DATA_FIELD]]);
    assert.deepEqual(pick(schema.properties[INIT_DATA_FIELD], ['type', 'minLength', 'maxLength']), {
      type: 'string',
      minLength: 1,
      maxLength: SCHEMA_LIMITS.initDataMaxLength,
    });
    assert.equal(Object.hasOwn(withoutBot, MINI_APP_URL), false);
  });
});

describe('POST /api/v1/auth/telegram/mini-app: what it refuses without a database', () => {
  test('answers initData that is empty, missing or longer than SCHEMA_LIMITS.initDataMaxLength with 422 that names initData, and never with its value, nor in the log', async (t) => {
    const { fastify, sink } = await buildApp(t);
    const tooLong = signInitData({ user: ANNA, start_param: FILLER.repeat(SCHEMA_LIMITS.initDataMaxLength) });
    const cases = [
      ['empty', { [INIT_DATA_FIELD]: '' }, ['minLength', 1]],
      ['missing', {}, ['required', null]],
      ['longer than the limit', { [INIT_DATA_FIELD]: tooLong }, ['maxLength', SCHEMA_LIMITS.initDataMaxLength]],
    ];
    const responses = await Promise.all(cases.map(([, payload]) => postMiniApp(fastify, { payload })));

    assert.deepEqual(
      responses.map((response, index) => [cases[index][0], response.statusCode, response.json().code, response.json().validation]),
      cases.map(([name, , [operator, operatorValue]]) => [name, 422, 'VALIDATION_ERROR', [{
        column: INIT_DATA_FIELD,
        columnValue: null,
        operator,
        operatorValue,
      }]]),
    );
    assert.deepEqual(responses.filter((response) => response.payload.includes(readHash(tooLong))).map((response) => response.statusCode), []);
    assert.deepEqual(findLeaks(sink, [tooLong]), []);
    assert.deepEqual(responses.map((response) => response.headers[HEADER.SET_COOKIE]), [undefined, undefined, undefined]);
  });

  test('refuses initData signed by the token of another bot, older than config.oauth.miniApp.maxAge, with a field given twice or signed without a user, with 401 AUTHENTICATION_ERROR before any call of the database and without a cookie; its log line names the check that failed, never initData or its hash', async (t) => {
    const { fastify, sink } = await buildApp(t);
    const staleDate = toUnixSeconds(nowUtc()) - STALE_FACTOR * convertStringToSeconds(fastify.config.oauth.miniApp.maxAge);
    const cases = [
      ['signed by the token of another bot', signInitData({ user: ANNA }, TELEGRAM_TEST_ENV.APP_ALERT_TELEGRAM_BOT_TOKEN), 'signature'],
      ['older than maxAge', signInitData({ user: ANNA, auth_date: String(staleDate) }), 'auth-date'],
      ['with a field given twice', `${signInitData({ user: ANNA })}&auth_date=${staleDate}`, 'form'],
      ['signed without a user', signInitData({ contact: JSON.stringify({ user_id: ANNA.id, first_name: ANNA.first_name }) }), 'user'],
    ];
    const responses = await Promise.all(cases.map(([, initData]) => postMiniApp(fastify, withInitData(initData))));

    assertRefused(responses, REFUSED_INIT_DATA, cases.map(([name]) => name));
    assert.deepEqual(
      responses.map((response) => readFailureLines(sink, response).map((line) => [line.level, line.err.code, line.err.cause])),
      cases.map(([, , check]) => [[LOG_LEVEL.WARN, 'AUTHENTICATION_ERROR', { check }]]),
    );
    assert.deepEqual(sink.lines.filter((line) => line.level >= LOG_LEVEL.ERROR), []);
    assert.deepEqual(findLeaks(sink, cases.map(([, initData]) => initData)), []);
  });

  test('answers a body of any other shape with 422 and never with 500, from loopback and from a client the limiter counts: JSON null, a text body, no body, initData as a number and as an object', async (t) => {
    const { fastify } = await buildApp(t);
    const shapes = [
      ['JSON null', { headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.JSON }, payload: 'null' }],
      ['a text body', { headers: { [HEADER.CONTENT_TYPE]: TEXT_TYPE }, payload: signInitData({ user: ANNA }) }],
      ['no body', {}],
      ['initData as a number', withInitData(ANNA.id)],
      ['initData as an object', withInitData({ user: ANNA })],
    ];
    const sources = [['loopback', {}], ['a client', { [HEADER.X_FORWARDED_FOR]: CLIENT }]];
    const cases = sources.flatMap(([source, headers]) => shapes.map(([shape, request]) => [`${shape} from ${source}`, {
      ...request,
      headers: { ...request.headers, ...headers },
    }]));
    const responses = await Promise.all(cases.map(([, request]) => postMiniApp(fastify, request)));

    assert.deepEqual(
      responses.map((response, index) => [cases[index][0], response.statusCode, response.json().code]),
      cases.map(([name]) => [name, 422, 'VALIDATION_ERROR']),
    );
  });
});
