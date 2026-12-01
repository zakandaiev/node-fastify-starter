import { assertRouteContract } from '#core/schema/route.js';
import { deriveWebhookSecret } from '#core/telegram/bot-api.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import useWebhookRoutes from '#root/src/routes/v1/webhooks/index.js';
import { accept, createAlertReceiver, readBlock } from '#root/tests/helper/alert.js';
import { readRequestId } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig, TEST_ENV } from '#root/tests/helper/config.js';
import {
  assertRefused,
  buildOpenApp,
  DEV_ENV,
  issueFor,
  listDeclaredRoutes,
  listOperations,
  OUTAGE,
  readSpec,
} from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import {
  KYIVSTAR_TEST_ENV,
  signTwilioRequest,
  SMS_TEST_ENV,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { createBotApiReceiver, readTelegramSection, TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import { nowUtc, toUnixSeconds } from '#utils/date.js';
import { UUID_REGEXP, uuidv7 } from '#utils/id.js';
import { freezeDeep, omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PUBLIC_UNLIMITED = Object.freeze({ auth: false, rateLimit: false });

const WEBHOOKS_URL = '/api/v1/webhooks';
const TWILIO_URL = `${WEBHOOKS_URL}/twilio`;
const KYIVSTAR_URL = `${WEBHOOKS_URL}/kyivstar`;
const MOVED_PREFIX = '/api/v2/webhooks';
const LOG_URL = '/api/v1/log/error';
const ME_URL = '/api/v1/users/me';
const EMAIL_CODE_URL = `${ME_URL}/email/code`;
const PHONE_CODE_URL = `${ME_URL}/phone/code`;
const PREVIEW_URL = '/api/v1/dev/notifications/user.welcome';

const ALLOWED_ORIGIN = `https://${TEST_ENV.APP_HOST}`;
const PLAIN_TEXT = 'text/plain';

// The settings of SMTP turn the email channel on, and with it the routes that confirm an email by a code.
const SMTP_ENV = Object.freeze({ APP_SMTP_HOST: 'smtp.example.com', APP_SMTP_PORT: '587', APP_SMTP_FROM: 'noreply@app.test' });
const PROVIDER = 'twilio';

const ROW_QUERY = `?id=${uuidv7()}`;
const OTHER_ROW_QUERY = `?id=${uuidv7()}`;

// Addresses a report may have been signed for, none of them the one the app gives Twilio.
const PLAIN_URL = `http://${TEST_ENV.APP_HOST}${TWILIO_URL}${ROW_QUERY}`;
const FOREIGN_URL = `https://webhooks.example.com${TWILIO_URL}${ROW_QUERY}`;

// The one the app gives Twilio with the default port written out: Twilio may sign either.
const PORT_URL = `https://${TEST_ENV.APP_HOST}:443${TWILIO_URL}${ROW_QUERY}`;

const OTHER_ACCOUNT_SID = `AC${'f'.repeat(32)}`;
const OTHER_AUTH_TOKEN = '0123456789abcdef'.repeat(2);

// What Twilio posts of a message on its way: a status before the last, and parameters beside the four the route reads.
const SENT_REPORT = freezeDeep({
  AccountSid: TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID,
  ApiVersion: '2010-04-01',
  From: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
  MessageSid: 'SM0123456789abcdef0123456789abcdef',
  MessageStatus: 'sent',
  SmsSid: 'SM0123456789abcdef0123456789abcdef',
  SmsStatus: 'sent',
  To: '+380671234567',
});
const DELIVERED_REPORT = freezeDeep({ ...SENT_REPORT, MessageStatus: 'delivered', SmsStatus: 'delivered' });
const READ_FIELDS = Object.freeze(['MessageSid', 'MessageStatus', 'ErrorCode', 'AccountSid']);

// A status before the last tells nothing of the delivery, nor does one Twilio adds later.
const PASSING_STATUSES = Object.freeze(['accepted', 'queued', 'sending', 'sent', 'partially_delivered']);

const FIELD_MAX_LENGTH = 64;
const LONG_STATUS = 's'.repeat(FIELD_MAX_LENGTH + 1);

// A provider has no other way to sign: the refusal names no scheme.
const UNSIGNED = Object.freeze({ statusCode: 401, code: 'AUTHENTICATION_ERROR', message: 'Authentication error' });
const UNSUPPORTED = Object.freeze({ statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE_ERROR', message: 'Unsupported media type' });
const NOT_FOUND = Object.freeze({ statusCode: 404, code: 'NOT_FOUND_ERROR', message: 'Not found' });

const REFUSED_MESSAGE = 'Webhook refused: no valid signature';
const REFUSED_TITLE = 'Webhook refused';
const HELD_MESSAGE = 'Alert held back';
const INTERNAL_SPACE = 'internal';

const TIERS = freezeDeep({ guest: { max: 2, window: '1m' }, user: { max: 4, window: '1m' } });
const CLIENT_IP = '203.0.113.10';

const BOT_URL = `${WEBHOOKS_URL}/telegram`;
const BOT = 'telegram';
const BOT_TOKEN = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN;
const BOT_SECRET = deriveWebhookSecret(BOT_TOKEN);
const OTHER_BOT_SECRET = deriveWebhookSecret('123456789:another-token_of-another-bot');
const BOT_BODY_LIMIT = 256 * 1024;
const UPDATE_FIELDS = Object.freeze(['update_id', 'message', 'my_chat_member']);

const PRIVATE_CHAT_ID = 123456789;
const GROUP_CHAT_ID = -1001234567890;
const MESSAGE_ID = 7;
const UPDATE_ID = 815001234;

// The address Twilio is told at each send, and so the one it signs: that of the app, whatever host a request names.
function readSignedUrl(fastify, query = ROW_QUERY) {
  return `${fastify.config.app.url}${TWILIO_URL}${query}`;
}

function toForm(params) {
  return new URLSearchParams(params).toString();
}

function withSignature(signature, headers = {}) {
  return { ...headers, [HEADER.X_TWILIO_SIGNATURE]: signature };
}

function postForm(fastify, {
  path = TWILIO_URL,
  query = ROW_QUERY,
  params = SENT_REPORT,
  headers = {},
} = {}) {
  return fastify.inject({
    method: 'POST',
    url: `${path}${query}`,
    headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED, ...headers },
    payload: toForm(params),
  });
}

// As Twilio posts a report: signed over the address it was told and every parameter it sends.
function postSigned(fastify, { query = ROW_QUERY, params = SENT_REPORT, headers } = {}) {
  const signature = signTwilioRequest(readSignedUrl(fastify, query), params);

  return postForm(fastify, { query, params, headers: withSignature(signature, headers) });
}

// A request from the loopback that names no client is one of the own network, which no limit counts.
function from(ip) {
  return { [HEADER.X_FORWARDED_FOR]: ip };
}

function repeat(count, value) {
  return Array.from({ length: count }, () => value);
}

function readStatuses(responses) {
  return responses.map((response) => response.statusCode);
}

function describeAlert({ body }) {
  return { title: body.title, throttleClass: body.throttleClass, provider: readBlock(body, 'Error').provider };
}

async function readWebhookOperations(t, env) {
  const response = await readSpec(await buildDownApp(t, { env: { ...DEV_ENV, ...env } }));

  assert.equal(response.statusCode, 200);

  return listOperations(response.json().paths, WEBHOOKS_URL);
}

describe('the webhook route of Twilio: where it is', () => {
  test('without the settings of Twilio the folder declares no route, with no SMS provider and with Kyivstar alone, which reports no delivery: a report to either path is the 404 of an unknown one', async (t) => {
    const envs = [{}, KYIVSTAR_TEST_ENV];
    const declared = await mapSeries(envs, async (env) => listDeclaredRoutes(await buildDownApp(t, { env }), useWebhookRoutes, MOVED_PREFIX));
    const apps = await mapSeries(envs, (env) => buildDownApp(t, { env }));
    const responses = await mapSeries(apps, async (fastify) => [await postSigned(fastify), await postForm(fastify, { path: KYIVSTAR_URL })]);

    assert.deepEqual(declared, [[], []]);
    assertRefused(responses.flat(), NOT_FOUND);
  });

  test('with the settings of Twilio the folder declares POST /twilio alone, public and outside the rate limiter, by the contract, whether Kyivstar has its settings or not', async (t) => {
    const declared = await mapSeries([TWILIO_TEST_ENV, SMS_TEST_ENV], async (env) => listDeclaredRoutes(await buildDownApp(t, { env }), useWebhookRoutes, MOVED_PREFIX));

    assert.deepEqual(
      declared.map((routes) => routes.map(({ method, url, security }) => [method, url, security])),
      repeat(declared.length, [['POST', `${MOVED_PREFIX}/twilio`, PUBLIC_UNLIMITED]]),
    );
    declared.flat().forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });
});

describe('the webhook route of Twilio: what it refuses', () => {
  test('a form without X-Twilio-Signature, or signed with another token, over another body, for another row, over another scheme or host, or with a signature of no HMAC, is 401 AUTHENTICATION_ERROR that names no scheme and may not be stored, with the database down', async (t) => {
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV });
    const url = readSignedUrl(fastify);
    const forgeries = [
      ['without a signature', {}],
      ['signed with another token', withSignature(signTwilioRequest(url, SENT_REPORT, OTHER_AUTH_TOKEN))],
      ['signed over another body', withSignature(signTwilioRequest(url, DELIVERED_REPORT))],
      ['signed for another row', withSignature(signTwilioRequest(readSignedUrl(fastify, OTHER_ROW_QUERY), SENT_REPORT))],
      ['signed over http', withSignature(signTwilioRequest(PLAIN_URL, SENT_REPORT))],
      ['signed over another host', withSignature(signTwilioRequest(FOREIGN_URL, SENT_REPORT))],
      ['with a signature of no HMAC', withSignature('not-a-signature')],
    ];
    const responses = await mapSeries(forgeries, ([, headers]) => postForm(fastify, { headers }));

    assertRefused(responses, UNSIGNED, forgeries.map(([name]) => name));
  });

  test('a form signed with the token of the app is 401 all the same when its AccountSid is that of another account or is not there: such a report is not of the app', async (t) => {
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV });
    const reports = [
      ['of another account', { ...SENT_REPORT, AccountSid: OTHER_ACCOUNT_SID }],
      ['of no account', omit(SENT_REPORT, ['AccountSid'])],
    ];
    const responses = await mapSeries(reports, ([, params]) => postSigned(fastify, { params }));

    assertRefused(responses, UNSIGNED, reports.map(([name]) => name));
  });

  test('the signature comes before the validation: a form whose status is longer than its field takes is 401 unsigned, and only signed the 422 of that field', async (t) => {
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV });
    const params = { ...SENT_REPORT, MessageStatus: LONG_STATUS };
    const unsigned = await postForm(fastify, { params });
    const signed = await postSigned(fastify, { params });
    const { code, validation } = signed.json();

    assertRefused([unsigned], UNSIGNED);
    assert.deepEqual(
      [signed.statusCode, code, validation.map((entry) => pick(entry, ['column', 'operator', 'operatorValue']))],
      [422, 'VALIDATION_ERROR', [{ column: 'MessageStatus', operator: 'maxLength', operatorValue: FIELD_MAX_LENGTH }]],
    );
  });

  test('a body of JSON, of plain text or none at all is 415 whether it is signed or not, before the signature is looked at: the route takes the form Twilio posts and no other', async (t) => {
    const sink = createLogSink();
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV, logger: { level: 'warn', stream: sink.stream } });
    const signature = withSignature(signTwilioRequest(readSignedUrl(fastify), SENT_REPORT));
    const requests = [
      ['JSON', { payload: SENT_REPORT }],
      ['signed JSON', { headers: signature, payload: SENT_REPORT }],
      ['plain text', { headers: { ...signature, [HEADER.CONTENT_TYPE]: PLAIN_TEXT }, payload: toForm(SENT_REPORT) }],
      ['no body', { headers: signature }],
    ];
    const responses = await mapSeries(requests, ([, request]) => fastify.inject({ method: 'POST', url: `${TWILIO_URL}${ROW_QUERY}`, ...request }));

    assertRefused(responses, UNSUPPORTED, requests.map(([name]) => name));
    assert.deepEqual(findLogLines(sink, REFUSED_MESSAGE), []);
  });

  test('a refusal is told by a warn line that names the provider and by a warning alert that a second refusal within its dedupe window does not repeat: neither carries the signature nor a value of the form', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const fastify = await buildDownApp(t, {
      env: { ...TWILIO_TEST_ENV, ...receiver.env.webhook },
      alert: receiver.config.alert,
      logger: { level: 'debug', stream: sink.stream },
    });
    const forged = signTwilioRequest(readSignedUrl(fastify), SENT_REPORT, OTHER_AUTH_TOKEN);
    const responses = await mapSeries([forged, forged], (signature) => postForm(fastify, { headers: withSignature(signature) }));
    const alerts = await waitFor(() => receiver.requests.length > 0 && receiver.requests, 'the alert of the refusal');
    const told = JSON.stringify([sink.lines, alerts.map(({ body }) => body)]);
    const secrets = [forged, SENT_REPORT.AccountSid, SENT_REPORT.MessageSid, SENT_REPORT.From, SENT_REPORT.To];

    assert.deepEqual(readStatuses(responses), [401, 401]);
    assert.deepEqual(
      findLogLines(sink, REFUSED_MESSAGE).map((line) => [line.level, line.requestId, line.webhook]),
      responses.map((response) => [LOG_LEVEL.WARN, readRequestId(response), { provider: PROVIDER }]),
    );
    assert.deepEqual(alerts.map((request) => describeAlert(request)), [{ title: REFUSED_TITLE, throttleClass: THROTTLE_CLASS.WARNING, provider: PROVIDER }]);
    assert.deepEqual(
      findLogLines(sink, HELD_MESSAGE).map((line) => [line.requestId, line.alert]),
      [[readRequestId(responses[1]), { space: INTERNAL_SPACE, title: REFUSED_TITLE, isDeduped: true }]],
    );
    assert.deepEqual(secrets.filter((secret) => told.includes(secret)), []);
  });
});

describe('the webhook route of Twilio: what it takes without the database', () => {
  test('answers 204 with no body to a signed report of a status before the last, one Twilio adds later among them, and to a signed report that names no row, while the database is down: neither is a delivery to record', async (t) => {
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV });
    const passing = await mapSeries(PASSING_STATUSES, (status) => postSigned(fastify, { params: { ...SENT_REPORT, MessageStatus: status } }));
    const rowless = await postSigned(fastify, { query: '', params: DELIVERED_REPORT });

    assert.deepEqual(
      [...passing, rowless].map((response) => [response.statusCode, response.body]),
      repeat(PASSING_STATUSES.length + 1, [204, '']),
    );
  });

  test('takes a signature over its address with the default port written out, and checks one over every parameter of the form: a signature over the four the route reads alone is refused', async (t) => {
    const fastify = await buildDownApp(t, { env: TWILIO_TEST_ENV });
    const withPort = await postForm(fastify, { headers: withSignature(signTwilioRequest(PORT_URL, SENT_REPORT)) });
    const readOnly = await postForm(fastify, { headers: withSignature(signTwilioRequest(readSignedUrl(fastify), pick(SENT_REPORT, READ_FIELDS))) });

    assert.deepEqual(readStatuses([withPort, readOnly]), [204, 401]);
  });

  test('is outside the rate limiter: a client past the max of its tier still gets the 401 of an unsigned form and the 204 of a signed one, and none of them takes from the quota of its other requests', async (t) => {
    const fastify = await buildDownApp(t, { env: { ...DEV_ENV, ...TWILIO_TEST_ENV }, rateLimit: { tiers: TIERS } });
    const count = TIERS.guest.max + 1;
    const unsigned = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => postForm(fastify, { headers }));
    const signed = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => postSigned(fastify, { headers }));
    const previews = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => fastify.inject({ url: PREVIEW_URL, headers }));

    assert.deepEqual(readStatuses(unsigned), repeat(count, 401));
    assert.deepEqual(readStatuses(signed), repeat(count, 204));
    assert.deepEqual(readStatuses(previews), [...repeat(TIERS.guest.max, 200), 429]);
  });
});

describe('the parser of a form: where it lives', () => {
  test('a form posted anywhere but to a webhook is still 415 while the route of Twilio takes one: to the report of a frontend error from an allowed origin, and to POST /me/email/code, POST /me/phone/code and PATCH /me with the token of a live session', async (t) => {
    const fastify = await buildOpenApp(t, { env: { ...SMTP_ENV, ...TWILIO_TEST_ENV } });
    const { headers } = issueFor(fastify);
    const forms = [
      ['POST /log/error', { method: 'POST', url: LOG_URL, headers: { origin: ALLOWED_ORIGIN } }, { 'error[message]': 'Script error' }],
      ['POST /users/me/email/code', { method: 'POST', url: EMAIL_CODE_URL, headers }, { email: 'anna@example.com' }],
      ['POST /users/me/phone/code', { method: 'POST', url: PHONE_CODE_URL, headers }, { phone: SENT_REPORT.To }],
      ['PATCH /users/me', { method: 'PATCH', url: ME_URL, headers }, { firstName: 'Anna' }],
    ];
    const responses = await mapSeries(forms, ([, request, params]) => fastify.inject({
      ...request,
      headers: { ...request.headers, [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED },
      payload: toForm(params),
    }));
    const report = await postSigned(fastify);

    assertRefused(responses, UNSUPPORTED, forms.map(([name]) => name));
    assert.equal(report.statusCode, 204);
  });
});

describe('the webhook route of Twilio: what it says', () => {
  test('in dev mode with the settings of Twilio the spec documents POST /api/v1/webhooks/twilio under the tag Webhooks without a security requirement: the id of the row in the query, a form of the four fields the route reads as its body, each optional, and 204 with no body; without them the spec has no webhook', async (t) => {
    const [operations, withoutTwilio] = await mapSeries([TWILIO_TEST_ENV, KYIVSTAR_TEST_ENV], (env) => readWebhookOperations(t, env));
    const [[name, operation]] = operations;
    const { content } = operation.requestBody;
    const form = content[MEDIA_TYPE.FORM_URLENCODED].schema;

    assert.deepEqual([operations.length, name, operation.tags, operation.security], [1, `POST ${TWILIO_URL}`, ['Webhooks'], undefined]);
    assert.deepEqual(
      operation.parameters.map((parameter) => [parameter.in, parameter.name, parameter.required, parameter.schema.pattern]),
      [['query', 'id', false, UUID_REGEXP.source]],
    );
    assert.deepEqual(Object.keys(content), [MEDIA_TYPE.FORM_URLENCODED]);
    assert.deepEqual(omit(form, ['properties']), { type: 'object', additionalProperties: false });
    assert.deepEqual(Object.keys(form.properties), READ_FIELDS);
    assert.deepEqual(operation.responses['204'], { description: 'No Content' });
    assert.equal(Object.hasOwn(operation.responses, '401'), true);
    assert.deepEqual(withoutTwilio, []);
  });
});

function withSecret(secret = BOT_SECRET, headers = {}) {
  return { ...headers, [HEADER.X_TELEGRAM_BOT_API_SECRET_TOKEN]: secret };
}

function postUpdate(fastify, update, headers = withSecret()) {
  return fastify.inject({
    method: 'POST',
    url: BOT_URL,
    headers,
    payload: update,
  });
}

// The chats as Telegram writes them, with fields beside the two the route reads.
function privateChat() {
  return {
    id: PRIVATE_CHAT_ID,
    type: 'private',
    first_name: 'Anna',
    username: 'anna_k',
  };
}

function groupChat() {
  return { id: GROUP_CHAT_ID, type: 'supergroup', title: 'Team' };
}

function readNowSeconds() {
  return toUnixSeconds(nowUtc());
}

// A message as Telegram posts it, with what the route does not read beside what it does.
function messageUpdate(text, { chat = privateChat(), languageCode = 'en' } = {}) {
  return {
    update_id: UPDATE_ID,
    message: {
      message_id: MESSAGE_ID,
      date: readNowSeconds(),
      text,
      chat,
      from: {
        id: chat.id,
        is_bot: false,
        first_name: 'Anna',
        language_code: languageCode,
      },
    },
  };
}

function memberUpdate(status, chat = privateChat()) {
  return {
    update_id: UPDATE_ID,
    my_chat_member: {
      chat,
      from: { id: chat.id, is_bot: false, first_name: 'Anna' },
      date: readNowSeconds(),
      old_chat_member: { status: 'member', user: { id: 1, is_bot: true } },
      new_chat_member: { status, user: { id: 1, is_bot: true } },
    },
  };
}

// The bot of the env, its Bot API at a receiver of the test; no database.
async function openBotApp(t, sections = {}) {
  const receiver = await createBotApiReceiver(t);
  const fastify = await buildDownApp(t, {
    ...sections,
    env: { ...TELEGRAM_BOT_ENV, ...sections.env },
    notification: { telegram: readTelegramSection(receiver) },
  });

  return { fastify, receiver };
}

describe('the webhook route of the bot: where it is', () => {
  test('without the settings of the bot the folder declares no route of it, with the settings of Twilio as without them, and an update with the secret is the 404 of an unknown path', async (t) => {
    const envs = [{}, TWILIO_TEST_ENV];
    const declared = await mapSeries(envs, async (env) => listDeclaredRoutes(await buildDownApp(t, { env }), useWebhookRoutes, MOVED_PREFIX));
    const apps = await mapSeries(envs, (env) => buildDownApp(t, { env }));
    const responses = await mapSeries(apps, (fastify) => postUpdate(fastify, messageUpdate('/start')));

    assert.deepEqual(declared.map((routes) => routes.filter((route) => route.url.endsWith(`/${BOT}`))), [[], []]);
    assertRefused(responses, NOT_FOUND);
  });

  test('with the settings of the bot the folder declares POST /telegram, public and outside the rate limiter, which reads a body of up to webhookBodyLimit, 256 KiB, of config.notification.telegram: alone, and beside the route of Twilio when Twilio has its settings, by the contract', async (t) => {
    const envs = [TELEGRAM_BOT_ENV, { ...TELEGRAM_BOT_ENV, ...TWILIO_TEST_ENV }];
    const declared = await mapSeries(envs, async (env) => listDeclaredRoutes(await buildDownApp(t, { env }), useWebhookRoutes, MOVED_PREFIX));
    const botRoute = ['POST', `${MOVED_PREFIX}/${BOT}`, PUBLIC_UNLIMITED, BOT_BODY_LIMIT];

    assert.deepEqual(declared.map((routes) => routes.map(({
      method,
      url,
      security,
      bodyLimit,
    }) => [method, url, security, bodyLimit])), [
      [botRoute],
      [['POST', `${MOVED_PREFIX}/${PROVIDER}`, PUBLIC_UNLIMITED, undefined], botRoute],
    ]);
    assert.equal(createTestConfig().notification.telegram.webhookBodyLimit, BOT_BODY_LIMIT);
    declared.flat().forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });
});

describe('the webhook route of the bot: what it refuses', () => {
  test('an update without X-Telegram-Bot-Api-Secret-Token, with the secret of another bot, with the token of the bot in its place, with the secret cut short, in capitals or empty is 401 AUTHENTICATION_ERROR that names no scheme and may not be stored, with the database down', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const forgeries = [
      ['without a secret', {}],
      ['with the secret of another bot', withSecret(OTHER_BOT_SECRET)],
      ['with the token of the bot', withSecret(BOT_TOKEN)],
      ['with the secret cut short', withSecret(BOT_SECRET.slice(1))],
      ['with the secret in capitals', withSecret(BOT_SECRET.toUpperCase())],
      ['with an empty secret', withSecret('')],
    ];
    const responses = await mapSeries(forgeries, ([, headers]) => postUpdate(fastify, messageUpdate('/start'), headers));

    assertRefused(responses, UNSIGNED, forgeries.map(([name]) => name));
    assert.deepEqual(receiver.requests, []);
  });

  test('the secret comes before the body: without it a body over webhookBodyLimit, invalid JSON and plain text are 401, and with it the first is 413 and the second 400', async (t) => {
    const { fastify } = await openBotApp(t);
    const json = { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.JSON };
    const bodies = [
      ['a body over the limit', JSON.stringify({ update_id: UPDATE_ID, message: { text: 'x'.repeat(BOT_BODY_LIMIT) } }), json],
      ['invalid JSON', '{"update_id":', json],
      ['plain text', '/start', { [HEADER.CONTENT_TYPE]: PLAIN_TEXT }],
    ];
    const unsigned = await mapSeries(bodies, ([, payload, headers]) => postUpdate(fastify, payload, headers));
    const signed = await mapSeries(bodies.slice(0, 2), ([, payload, headers]) => postUpdate(fastify, payload, withSecret(BOT_SECRET, headers)));

    assertRefused(unsigned, UNSIGNED, bodies.map(([name]) => name));
    assert.deepEqual(signed.map((response) => [response.statusCode, response.json().code]), [[413, 'PAYLOAD_TOO_LARGE_ERROR'], [400, 'BAD_REQUEST_ERROR']]);
  });

  test('a refusal is told by the warn line of a refused webhook, naming the bot as its provider, and by one warning alert that a second refusal within its dedupe window does not repeat: neither carries the secret, the token or a value of the update', async (t) => {
    const alerts = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const { fastify } = await openBotApp(t, {
      env: alerts.env.webhook,
      alert: alerts.config.alert,
      logger: { level: 'debug', stream: sink.stream },
    });
    const token = 'RefusedLinkToken_0123456789';
    const responses = await mapSeries([OTHER_BOT_SECRET, OTHER_BOT_SECRET], (secret) => postUpdate(fastify, messageUpdate(`/start ${token}`), withSecret(secret)));
    const received = await waitFor(() => alerts.requests.length > 0 && alerts.requests, 'the alert of the refusal');
    const told = JSON.stringify([sink.lines, received.map(({ body }) => body)]);

    assert.deepEqual(readStatuses(responses), [401, 401]);
    assert.deepEqual(
      findLogLines(sink, REFUSED_MESSAGE).map((line) => [line.level, line.requestId, line.webhook]),
      responses.map((response) => [LOG_LEVEL.WARN, readRequestId(response), { provider: BOT }]),
    );
    assert.deepEqual(received.map((request) => describeAlert(request)), [{ title: REFUSED_TITLE, throttleClass: THROTTLE_CLASS.WARNING, provider: BOT }]);
    assert.deepEqual(
      findLogLines(sink, HELD_MESSAGE).map((line) => [line.requestId, line.alert]),
      [[readRequestId(responses[1]), { space: INTERNAL_SPACE, title: REFUSED_TITLE, isDeduped: true }]],
    );
    assert.deepEqual([OTHER_BOT_SECRET, BOT_SECRET, BOT_TOKEN, token, String(PRIVATE_CHAT_ID)].filter((secret) => told.includes(secret)), []);
  });
});

describe('the webhook route of the bot: what it takes without the database', () => {
  test('answers 204 with no body, while the database is down, to every update it has nothing to do with, and the bot says nothing: a kind of update it does not read, a message that is no /start or /stop, a /start of more than a link, a /stop of more than the command, a command in a group, a change of the bot in a group or of a status other than kicked and member, and an update of nothing', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const photo = omit(messageUpdate('/start').message, ['text']);
    const updates = [
      ['an edited message', { update_id: UPDATE_ID, edited_message: messageUpdate('/start').message }],
      ['a post of a channel', { update_id: UPDATE_ID, channel_post: messageUpdate('/start', { chat: groupChat() }).message }],
      ['a message that is no command', messageUpdate('Hello')],
      ['another command', messageUpdate('/help')],
      ['/start named for the bot', messageUpdate('/start@AcmeNoticesBot')],
      ['/start of two words', messageUpdate('/start one two')],
      ['/start of a parameter longer than Telegram takes', messageUpdate(`/start ${'a'.repeat(65)}`)],
      ['/stop named for the bot', messageUpdate('/stop@AcmeNoticesBot')],
      ['/stop of a parameter', messageUpdate('/stop now')],
      ['a message without a text', { update_id: UPDATE_ID, message: { ...photo, photo: [{ file_id: 'photo-file', width: 90, height: 90 }] } }],
      ['/start in a group', messageUpdate('/start', { chat: groupChat() })],
      ['/stop in a group', messageUpdate('/stop', { chat: groupChat() })],
      ['a block of the bot in a group', memberUpdate('kicked', groupChat())],
      ['a status of the bot other than kicked or member', memberUpdate('left')],
      ['an update of nothing', { update_id: UPDATE_ID }],
    ];
    const responses = await mapSeries(updates, ([, update]) => postUpdate(fastify, update));

    assert.deepEqual(
      responses.map((response, index) => [updates[index][0], response.statusCode, response.body]),
      updates.map(([name]) => [name, 204, '']),
    );
    assert.deepEqual(receiver.requests, []);
  });

  test('answers 500 to the updates that need the database while it is down, which Telegram sends again, and the bot says nothing: a bare /start, whose reply depends on whether the chat is linked, a /start of a deep link, a /stop, which unlinks the chat or tells it to open a new link, a block and an unblock of the bot in a private chat', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const updates = [
      ['a bare /start', messageUpdate('/start')],
      ['a /start of a deep link', messageUpdate('/start Hq3kT0vYp9XcL2mN8bR5sW1aZ7eU4iO6gJdFqPxKyCw')],
      ['a /stop', messageUpdate('/stop')],
      ['a block of the bot', memberUpdate('kicked')],
      ['an unblock of the bot', memberUpdate('member')],
    ];
    const responses = await mapSeries(updates, ([, update]) => postUpdate(fastify, update));

    assertRefused(responses, OUTAGE, updates.map(([name]) => name));
    assert.deepEqual(receiver.requests, []);
  });

  test('is outside the rate limiter: a client past the max of its tier still gets the 401 of an update without the secret and the 204 of one with it, and none of them takes from the quota of its other requests', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const fastify = await buildOpenApp(t, {
      env: { ...DEV_ENV, ...TELEGRAM_BOT_ENV },
      rateLimit: { tiers: TIERS },
      notification: { telegram: readTelegramSection(receiver) },
    });
    const count = TIERS.guest.max + 1;
    const update = messageUpdate('Hello');
    const unsigned = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => postUpdate(fastify, update, headers));
    const signed = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => postUpdate(fastify, update, withSecret(BOT_SECRET, headers)));
    const previews = await mapSeries(repeat(count, from(CLIENT_IP)), (headers) => fastify.inject({ url: PREVIEW_URL, headers }));

    assert.deepEqual(readStatuses(unsigned), repeat(count, 401));
    assert.deepEqual(readStatuses(signed), repeat(count, 204));
    assert.deepEqual(readStatuses(previews), [...repeat(TIERS.guest.max, 200), 429]);
  });
});

describe('the webhook route of the bot: what it says', () => {
  test('in dev mode with the settings of the bot the spec documents POST /api/v1/webhooks/telegram under the tag Webhooks without a security requirement: a JSON body of the update id, the message and the change of the bot in a chat, each optional and each object closed to what the route reads, and 204 with no body; without them the spec has no route of the bot', async (t) => {
    const [operations, withoutBot] = await mapSeries([TELEGRAM_BOT_ENV, TWILIO_TEST_ENV], (env) => readWebhookOperations(t, env));
    const [[name, operation]] = operations;
    const { content } = operation.requestBody;
    const body = content[MEDIA_TYPE.JSON].schema;
    const { message, my_chat_member: change } = body.properties;

    assert.deepEqual([operations.length, name, operation.tags, operation.security], [1, `POST ${BOT_URL}`, ['Webhooks'], undefined]);
    assert.deepEqual([Object.keys(content), operation.parameters], [[MEDIA_TYPE.JSON], undefined]);
    assert.deepEqual([Object.keys(body.properties), body.required, body.additionalProperties], [UPDATE_FIELDS, undefined, false]);
    assert.deepEqual(
      [message, message.properties.chat, message.properties.from, change, change.properties.new_chat_member].map((schema) => [Object.keys(schema.properties), schema.additionalProperties]),
      [[['date', 'text', 'chat', 'from'], false], [['id', 'type'], false], [['language_code'], false], [['date', 'chat', 'new_chat_member'], false], [['status'], false]],
    );
    assert.deepEqual(operation.responses['204'], { description: 'No Content' });
    assert.equal(Object.hasOwn(operation.responses, '401'), true);
    assert.deepEqual(withoutBot.map(([operationName]) => operationName), [`POST ${TWILIO_URL}`]);
  });
});
