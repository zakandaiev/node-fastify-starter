import { settleAlerts } from '#core/alert/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { CAPTCHA_REFUSAL } from '#enums/captcha-refusal.js';
import { HEADER } from '#enums/header.js';
import { SCOPE } from '#enums/scope.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { errorBody } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import {
  answerSiteverify,
  CAPTCHA_TEST_ENV,
  CAPTCHA_TEST_TOKEN,
  createSiteverifyReceiver,
  refuseSiteverify,
} from '#root/tests/helper/captcha.js';
import { buildOpenApp, issueFor } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import {
  createPdf,
  createUploadSection,
  filePart,
  listStored,
  textPart,
  withForm,
} from '#root/tests/helper/multipart.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const ACTION = CAPTCHA_ACTION.PHONE_CODE;

const OPEN_URL = '/captcha/open';
const OWN_URL = '/captcha/own';
const SCOPED_URL = '/captcha/scoped';
const LIMITED_URL = '/captcha/limited';
const FORM_URL = '/captcha/form';
const PLAIN_URL = '/captcha/plain';

const PDF = 'application/pdf';
const KB = 1024;

const REFUSED_TITLE = 'Captcha check refused';
const LOW_SCORE_TITLE = 'Captcha low score, request allowed';
const UPSTREAM_TITLE = 'Upstream service failed';
const REQUEST_FAILED_MESSAGE = 'Request failed';
const ON_MESSAGE = 'Captcha checks are on';
const OFF_MESSAGE = 'Captcha checks are off: APP_RECAPTCHA_SECRET is not set, so the routes with security.captcha take requests unchecked';
const REFUSED_MESSAGE = 'A request came to a route with a captcha without a token Google takes for it: a bot is refused so, and so is a user of a frontend that sends none, sends one twice or for another action, or runs on a host outside the origins of the app';
const LOW_SCORE_MESSAGE = 'Google scored a request below config.captcha.lowScore and it went through: real people get 0.3 without billing, and a run of these is a bot that passes the captcha';

const WARNING_CLASS = 'warning';
const FAILURE_CLASS = 'failure';

// inject() comes from loopback: a client the limiter counts is named in X-Forwarded-For, which a trusted proxy may write.
const CLIENT = '8.8.8.8';

// The key of the limiter for a request of inject(), which names no client.
const LOOPBACK_BUCKET = 'ip:127.0.0.1';

// The throttle of the alerts runs on the clock of the process while Redis is down: 5 ms is well past NO_THROTTLE.
const THROTTLE_GAP_MS = 5;

const PASSED = Object.freeze({ isDone: true });

function declareRoutes(fastify, calls) {
  function handle() {
    calls.push(true);

    return PASSED;
  }

  const files = { fields: { scan: { maxSize: '1KB', mime: [PDF] } } };
  const formSchema = { body: { type: 'object', properties: { name: { type: 'string', maxLength: 20 } }, additionalProperties: false } };

  fastify.post(OPEN_URL, { security: { auth: false, captcha: ACTION } }, handle);
  fastify.post(OWN_URL, { security: { auth: true, captcha: ACTION } }, handle);
  fastify.post(SCOPED_URL, { security: { auth: true, scopes: [SCOPE.GROUPS_MANAGE], captcha: ACTION } }, handle);
  fastify.post(LIMITED_URL, { security: { auth: false, rateLimit: { max: 1, window: '1m' }, captcha: ACTION } }, handle);
  fastify.post(FORM_URL, { schema: formSchema, files, security: { auth: false, captcha: ACTION } }, handle);
  fastify.post(PLAIN_URL, { security: { auth: false } }, handle);
}

// The database is down and so is Redis: the alerts keep their state in the process, and nothing of a route reads either.
async function buildCaptchaApp(t, {
  respond,
  alertReceiver,
  isOff = false,
  build = buildDownApp,
} = {}) {
  const siteverify = await createSiteverifyReceiver(t, respond);
  const sink = createLogSink();
  const calls = [];
  const fastify = await build(t, {
    env: { ...(isOff ? {} : CAPTCHA_TEST_ENV), ...alertReceiver?.env.webhook },
    ...siteverify.config,
    alert: { ...alertReceiver?.config.alert, throttleWindow: NO_THROTTLE },
    upload: createUploadSection(),
    logger: { level: 'info', stream: sink.stream },
  });

  declareRoutes(fastify, calls);

  return {
    fastify,
    siteverify,
    sink,
    calls,
  };
}

function withToken(request, token = CAPTCHA_TEST_TOKEN) {
  return {
    method: 'POST',
    url: OPEN_URL,
    ...request,
    headers: { [HEADER.X_CAPTCHA_TOKEN]: token, ...request.headers },
  };
}

function sendInTurn(fastify, requests) {
  return mapSeries(requests, (request) => fastify.inject(request));
}

// Alerts of one class closer than NO_THROTTLE would be one.
function sendSpaced(fastify, requests) {
  return mapSeries(requests, async (request) => {
    const response = await fastify.inject(request);

    await sleep(THROTTLE_GAP_MS);

    return response;
  });
}

function waitForAlerts(receiver, count) {
  return waitFor(() => receiver.requests.length >= count && receiver.requests, `${count} alert(s) at the receiver`);
}

function describeAlert({ body }) {
  return { title: body.title, throttleClass: body.throttleClass, error: readBlock(body, 'Error') };
}

// By route, reason and client: the channels may take alerts in another order than they were sent.
function sortAlerts(receiver) {
  return receiver.requests
    .map((alert) => describeAlert(alert))
    .toSorted((one, other) => readAlertPlace(one).localeCompare(readAlertPlace(other)));
}

function readAlertPlace({ error }) {
  return [error.route, error.reason ?? '', error.bucket].join(' ');
}

function lowScoreOf(route, bucket) {
  return {
    route,
    action: ACTION,
    score: 0.3,
    lowScore: 0.5,
    bucket,
  };
}

function refusedAlertOf(route, details) {
  return {
    title: REFUSED_TITLE,
    throttleClass: WARNING_CLASS,
    error: {
      message: REFUSED_MESSAGE,
      route,
      action: ACTION,
      ...details,
    },
  };
}

function readFailureCauses(sink) {
  return findLogLines(sink, REQUEST_FAILED_MESSAGE).map((line) => [line.level, line.err.code, line.err.cause]);
}

function assertRefused(response) {
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), errorBody(response, 'CAPTCHA_ERROR', 'Captcha check failed'));
}

describe('captcha plugin: the start', () => {
  test('writes one line that the checks are on, with the low score', async (t) => {
    const { sink } = await buildCaptchaApp(t);

    assert.deepEqual(findLogLines(sink, ON_MESSAGE).map((line) => [line.level, line.captcha]), [[LOG_LEVEL.INFO, { lowScore: 0.5 }]]);
    assert.deepEqual(findLogLines(sink, OFF_MESSAGE), []);
  });

  test('without the secret writes that the checks are off, lets every request of a captcha route through and asks Google nothing', async (t) => {
    const {
      fastify, siteverify, sink, calls,
    } = await buildCaptchaApp(t, { isOff: true });
    const response = await fastify.inject({ method: 'POST', url: OPEN_URL });

    assert.deepEqual(findLogLines(sink, OFF_MESSAGE).map((line) => line.level), [LOG_LEVEL.INFO]);
    assert.deepEqual(findLogLines(sink, ON_MESSAGE), []);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), PASSED);
    assert.equal(calls.length, 1);
    assert.equal(siteverify.requests.length, 0);
  });

  test('without the secret still refuses at its declaration a route that names an action off the catalog or a method that may be sent again', async (t) => {
    const { fastify } = await buildCaptchaApp(t, { isOff: true });

    assert.throws(() => fastify.post('/captcha/typo', { security: { auth: false, captcha: 'login' } }, () => PASSED), /security\.captcha requires an action/);
    assert.throws(() => fastify.get('/captcha/read', { security: { auth: false, captcha: ACTION } }, () => PASSED), /a method that may be sent again/);
  });
});

describe('captcha plugin: a refusal', () => {
  test('answers a request without the token 400 CAPTCHA_ERROR before the handler, asks Google nothing, tells the reason in the line of the failure and in one warning alert', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const {
      fastify, siteverify, sink, calls,
    } = await buildCaptchaApp(t, { alertReceiver });
    const response = await fastify.inject({ method: 'POST', url: OPEN_URL });

    assertRefused(response);
    assert.equal(calls.length, 0);
    assert.equal(siteverify.requests.length, 0);
    assert.deepEqual(readFailureCauses(sink), [[LOG_LEVEL.WARN, 'CAPTCHA_ERROR', { action: ACTION, reason: CAPTCHA_REFUSAL.MISSING_TOKEN, bucket: LOOPBACK_BUCKET }]]);

    const alerts = await waitForAlerts(alertReceiver, 1);

    assert.deepEqual(alerts.map((alert) => describeAlert(alert)), [refusedAlertOf(`POST ${OPEN_URL}`, { reason: CAPTCHA_REFUSAL.MISSING_TOKEN, bucket: LOOPBACK_BUCKET })]);
  });

  test('refuses a token Google refuses, one of another host and one of another action, each with its reason', async (t) => {
    const answers = [
      refuseSiteverify('timeout-or-duplicate'),
      answerSiteverify({ hostname: 'evil.test' }),
      answerSiteverify({ action: 'login' }),
    ];
    const {
      fastify, siteverify, sink, calls,
    } = await buildCaptchaApp(t, { respond: () => answers.shift() });
    const responses = await sendInTurn(fastify, [withToken({}), withToken({}), withToken({})]);

    responses.forEach((response) => assertRefused(response));
    assert.equal(calls.length, 0);
    assert.equal(siteverify.findChecks().length, 3);
    assert.deepEqual(readFailureCauses(sink).map(([, , cause]) => cause), [
      {
        action: ACTION, reason: CAPTCHA_REFUSAL.EXPIRED_TOKEN, errorCodes: ['timeout-or-duplicate'], bucket: LOOPBACK_BUCKET,
      },
      {
        action: ACTION, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'evil.test', bucket: LOOPBACK_BUCKET,
      },
      {
        action: ACTION, reason: CAPTCHA_REFUSAL.WRONG_ACTION, answeredAction: 'login', bucket: LOOPBACK_BUCKET,
      },
    ]);
  });

  test('sends one alert for a route, a reason and a client: a repeat is held back, another client, reason or route gets one of its own', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const { fastify } = await buildCaptchaApp(t, { alertReceiver });
    const userId = uuidv7();
    const other = issueFor(fastify, [], { userId });
    const responses = await sendSpaced(fastify, [
      { method: 'POST', url: OPEN_URL },
      { method: 'POST', url: OPEN_URL },
      { method: 'POST', url: OPEN_URL, headers: other.headers },
      withToken({}, 'a token'),
      { method: 'POST', url: LIMITED_URL },
    ]);

    responses.forEach((response) => assertRefused(response));
    await settleAlerts(fastify.redis);

    assert.deepEqual(readTitles(alertReceiver), [REFUSED_TITLE, REFUSED_TITLE, REFUSED_TITLE, REFUSED_TITLE]);
    assert.deepEqual(sortAlerts(alertReceiver), [
      refusedAlertOf(`POST ${LIMITED_URL}`, { reason: CAPTCHA_REFUSAL.MISSING_TOKEN, bucket: LOOPBACK_BUCKET }),
      refusedAlertOf(`POST ${OPEN_URL}`, { reason: CAPTCHA_REFUSAL.MALFORMED_TOKEN, bucket: LOOPBACK_BUCKET }),
      refusedAlertOf(`POST ${OPEN_URL}`, { reason: CAPTCHA_REFUSAL.MISSING_TOKEN, bucket: LOOPBACK_BUCKET }),
      refusedAlertOf(`POST ${OPEN_URL}`, { reason: CAPTCHA_REFUSAL.MISSING_TOKEN, bucket: `user:${userId}` }),
    ]);
  });

  test('refuses before the body is read: a JSON the parser would refuse and a form the upload would refuse get the captcha refusal, and no file is stored', async (t) => {
    const { fastify, siteverify, calls } = await buildCaptchaApp(t);
    const { root } = fastify.config.upload.storage;
    const responses = await sendInTurn(fastify, [
      {
        method: 'POST', url: OPEN_URL, headers: { [HEADER.CONTENT_TYPE]: 'application/json' }, payload: '{"name":',
      },
      withForm({ method: 'POST', url: FORM_URL }, [
        textPart('name', 'x'.repeat(21)),
        filePart('scan', createPdf(4 * KB), { filename: 'scan.pdf', type: PDF }),
      ]),
    ]);

    responses.forEach((response) => assertRefused(response));
    assert.equal(calls.length, 0);
    assert.equal(siteverify.requests.length, 0);
    assert.deepEqual(await listStored(root), []);
  });
});

describe('captcha plugin: a pass', () => {
  test('lets a token Google takes through to the handler after one check, with no line or alert of its own', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const {
      fastify, siteverify, sink, calls,
    } = await buildCaptchaApp(t, { alertReceiver });
    const passed = await fastify.inject(withToken({}));

    assert.equal(passed.statusCode, 200);
    assert.deepEqual(passed.json(), PASSED);
    assert.equal(calls.length, 1);
    assert.equal(siteverify.findChecks().length, 1);
    assert.deepEqual(findLogLines(sink, LOW_SCORE_TITLE), []);

    await fastify.inject({ method: 'POST', url: OPEN_URL });
    await waitForAlerts(alertReceiver, 1);

    assert.deepEqual(readTitles(alertReceiver), [REFUSED_TITLE]);
  });

  test('lets a low score through with a warning line for each request and a warning alert for a route and a client', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const { fastify, sink, calls } = await buildCaptchaApp(t, { alertReceiver, respond: () => answerSiteverify({ score: 0.3 }) });
    const userId = uuidv7();
    const other = issueFor(fastify, [], { userId });
    const responses = await sendSpaced(fastify, [
      withToken({}),
      withToken({}),
      withToken({ headers: other.headers }),
      withToken({ url: LIMITED_URL }),
    ]);
    const open = lowScoreOf(`POST ${OPEN_URL}`, LOOPBACK_BUCKET);
    const user = lowScoreOf(`POST ${OPEN_URL}`, `user:${userId}`);
    const limited = lowScoreOf(`POST ${LIMITED_URL}`, LOOPBACK_BUCKET);

    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 200, 200]);
    assert.equal(calls.length, 4);
    assert.deepEqual(findLogLines(sink, LOW_SCORE_TITLE).map((line) => [line.level, line.captcha]), [open, open, user, limited].map((details) => [LOG_LEVEL.WARN, details]));

    await settleAlerts(fastify.redis);

    assert.deepEqual(sortAlerts(alertReceiver), [limited, open, user].map((details) => ({
      title: LOW_SCORE_TITLE,
      throttleClass: WARNING_CLASS,
      error: { message: LOW_SCORE_MESSAGE, ...details },
    })));
  });

  test('leaves a route without a captcha alone', async (t) => {
    const { fastify, siteverify } = await buildCaptchaApp(t);
    const response = await fastify.inject({ method: 'POST', url: PLAIN_URL });

    assert.equal(response.statusCode, 200);
    assert.equal(siteverify.requests.length, 0);
  });
});

describe('captcha plugin: no fault of the client', () => {
  test('answers 502 UPSTREAM_ERROR while Google fails, refuses the secret or is past the free quota, with the failure alert of the service and no refusal alert', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const answers = [
      { status: 500 },
      refuseSiteverify('invalid-input-secret'),
      answerSiteverify({ 'error-codes': ['Over free quota.'] }),
    ];
    const { fastify, calls } = await buildCaptchaApp(t, { alertReceiver, respond: () => answers.shift() });
    const responses = await sendInTurn(fastify, [withToken({}), withToken({}), withToken({})]);

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json().code]), [[502, 'UPSTREAM_ERROR'], [502, 'UPSTREAM_ERROR'], [502, 'UPSTREAM_ERROR']]);
    assert.equal(calls.length, 0);

    const alerts = await waitForAlerts(alertReceiver, 2);

    assert.equal(alerts.length, 2);
    assert.deepEqual(alerts.map(({ body }) => [body.title, body.throttleClass]), [[UPSTREAM_TITLE, FAILURE_CLASS], [UPSTREAM_TITLE, FAILURE_CLASS]]);
  });

  test('writes neither the token nor the secret into a log line or an alert', async (t) => {
    const alertReceiver = await createAlertReceiver(t, accept);
    const answers = [answerSiteverify({ score: 0.1 }), refuseSiteverify('invalid-input-response'), refuseSiteverify('invalid-input-secret')];
    const { fastify, sink } = await buildCaptchaApp(t, { alertReceiver, respond: () => answers.shift() });

    await sendInTurn(fastify, [withToken({}), withToken({}), withToken({})]);
    await waitForAlerts(alertReceiver, 3);

    [...sink.lines, ...alertReceiver.requests.map(({ body }) => body)].map((item) => JSON.stringify(item)).forEach((text) => {
      assert.ok(!text.includes(CAPTCHA_TEST_TOKEN), text);
      assert.ok(!text.includes(CAPTCHA_TEST_ENV.APP_RECAPTCHA_SECRET), text);
    });
  });
});

describe('captcha plugin: what comes first', () => {
  test('a foreign Origin, the limiter and the guard of a sign-in refuse before any check, and a refused check counts in the limit', async (t) => {
    const { fastify, siteverify } = await buildCaptchaApp(t);
    const foreign = await fastify.inject(withToken({ headers: { origin: 'https://evil.test' } }));
    const unsigned = await fastify.inject(withToken({ url: OWN_URL }));
    const limited = await sendInTurn(fastify, [
      { method: 'POST', url: LIMITED_URL, headers: { [HEADER.X_FORWARDED_FOR]: CLIENT } },
      withToken({ url: LIMITED_URL, headers: { [HEADER.X_FORWARDED_FOR]: CLIENT } }),
    ]);

    assert.deepEqual([foreign.statusCode, foreign.json().code], [403, 'ORIGIN_ERROR']);
    assert.deepEqual([unsigned.statusCode, unsigned.json().code], [401, 'AUTHENTICATION_ERROR']);
    assert.deepEqual(limited.map((response) => [response.statusCode, response.json().code]), [[400, 'CAPTCHA_ERROR'], [429, 'RATE_LIMIT_ERROR']]);
    assert.equal(siteverify.requests.length, 0);
  });

  test('the guard of scopes refuses before any check, and a user with the scope is checked', async (t) => {
    const { fastify, siteverify, calls } = await buildCaptchaApp(t, { build: buildOpenApp });
    const outsider = issueFor(fastify);
    const manager = issueFor(fastify, [SCOPE.GROUPS_MANAGE]);
    const [refused, passed] = await sendInTurn(fastify, [
      withToken({ url: SCOPED_URL, headers: outsider.headers }),
      withToken({ url: SCOPED_URL, headers: manager.headers }),
    ]);

    assert.deepEqual([refused.statusCode, refused.json().code], [403, 'AUTHORIZATION_ERROR']);
    assert.equal(passed.statusCode, 200);
    assert.equal(siteverify.findChecks().length, 1);
    assert.equal(calls.length, 1);
  });

  test('a page of an allowed origin may send the token: the preflight lets the header through', async (t) => {
    const { fastify } = await buildCaptchaApp(t);
    const response = await fastify.inject({
      method: 'OPTIONS',
      url: OPEN_URL,
      headers: {
        origin: 'https://app.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': HEADER.X_CAPTCHA_TOKEN,
      },
    });

    assert.equal(response.statusCode, 204);
    assert.match(response.headers['access-control-allow-headers'], new RegExp(HEADER.X_CAPTCHA_TOKEN));
  });
});
