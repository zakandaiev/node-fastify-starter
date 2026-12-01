import { settleAlerts } from '#core/alert/index.js';
import { createNotificationDrain } from '#core/notification/drain.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { createAlertReceiver, NO_THROTTLE, readBlock } from '#root/tests/helper/alert.js';
import { TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertError,
  assertNoContent,
  assertNotFound,
  ME_URL,
  migrateAndSeed,
  openRouteApp,
  send,
  signInAs,
} from '#root/tests/helper/route.js';
import { readAppRows, runInApp } from '#root/tests/helper/session.js';
import {
  answerSmsByDefault,
  createSmsReceiver,
  KYIVSTAR_TEST_ENV,
  readSmsSection,
  signTwilioRequest,
  SMS_PATH,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { omit, pick } from '#utils/object.js';
import { ALPHABET, randomString } from '#utils/random.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();

const SKIP = testRedis.skip || testDb.skip;

const WEBHOOK_URL = '/api/v1/webhooks/twilio';
const CODE_URL = `${ME_URL}/phone/code`;

// The address the app gives Twilio and checks a signature against: the public one of config.app, https by default.
const SIGNED_URL = `https://${TEST_ENV.APP_HOST}${WEBHOOK_URL}`;
const HTTPS_PORT = 443;
const ROW_PARAM = 'id';

const INTERNATIONAL_PREFIX = '+';
const MOBILE_PREFIX = `${INTERNATIONAL_PREFIX}38067`;
const SUBSCRIBER_DIGITS = 7;

// The sid the receiver gives each message Twilio takes, which the drain records and a report of the file names; and the
// sid of a message of another attempt.
const MESSAGE_SID = answerSmsByDefault({ path: SMS_PATH.TWILIO_MESSAGES }).body.sid;
const EARLIER_MESSAGE_SID = `SM${'fedcba9876543210'.repeat(2)}`;
const OTHER_ACCOUNT_SID = `AC${'fedcba9876543210'.repeat(2)}`;
const OTHER_AUTH_TOKEN = '0123456789abcdef'.repeat(2);
const API_VERSION = '2010-04-01';
const DONE_DATE = '2611301200';

const TWILIO_STATUS = Object.freeze({
  QUEUED: 'queued',
  SENDING: 'sending',
  SENT: 'sent',
  ACCEPTED: 'accepted',
  DELIVERED: 'delivered',
  UNDELIVERED: 'undelivered',
  FAILED: 'failed',
});
const BETWEEN_STATUSES = Object.freeze([TWILIO_STATUS.QUEUED, TWILIO_STATUS.SENDING, TWILIO_STATUS.SENT, TWILIO_STATUS.ACCEPTED]);

// Of the error codes of Twilio: an unknown handset is the recipient's, a text the carrier filtered is the app's.
const RECIPIENT_FAILURE_CODE = '30005';
const APP_FAILURE_CODE = '30007';

// The tests of the file raise the same alerts: a mark of their dedupe lasts a millisecond, but in the test that counts
// the alerts of many refusals.
const SHORT_DEDUPE = '0.001s';
const LONG_DEDUPE = '1h';

const APPLIED_MESSAGE = 'Delivery report applied';
const REFUSED_MESSAGE = 'Webhook refused: no valid signature';
const REFUSED_TITLE = 'Webhook refused';
const APP_FAILURE_TITLE = 'Notification provider reported a failure of the app';

const REPORT_ALERT_FIELDS = Object.freeze(['table', 'id', 'channel', 'provider', 'reason']);

const SMS_ROW_SQL = 'SELECT id FROM notifications WHERE user_id = :userId AND channel = :channel';
const ROW_SQL = 'SELECT * FROM notifications WHERE id = :id';
const WEB_ROW_SQL = `
  INSERT INTO notifications (id, user_id, channel, type, payload, status, sent_at)
  VALUES (:id, :userId, :channel, :type, '{}', :status, CURRENT_TIMESTAMP(3))
`;

// Twilio alone, unless the test says otherwise: the drain sends each code through it.
async function openWebhookApp(t, { sms = { env: TWILIO_TEST_ENV }, alert } = {}) {
  const alerts = await createAlertReceiver(t);
  const receiver = await createSmsReceiver(t);
  const sink = createLogSink();
  const fastify = await openRouteApp(t, testDb, {
    env: alerts.env.webhook,
    alert: {
      ...alerts.config.alert,
      throttleWindow: NO_THROTTLE,
      dedupeTtl: SHORT_DEDUPE,
      ...alert,
    },
    logger: { level: 'info', stream: sink.stream },
    notification: { sms: readSmsSection(receiver, sms) },
  });

  return {
    fastify,
    alerts,
    receiver,
    sink,
  };
}

function createNumber() {
  return `${MOBILE_PREFIX}${randomString(SUBSCRIBER_DIGITS, ALPHABET.DIGITS)}`;
}

function toDigits(number) {
  return number.slice(INTERNATIONAL_PREFIX.length);
}

function toQuery(id) {
  return `?${ROW_PARAM}=${id}`;
}

// A status callback as Twilio posts it, with the parameters the route does not name.
function toReport(number, status, extra = {}) {
  return {
    ApiVersion: API_VERSION,
    AccountSid: TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID,
    From: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
    MessageSid: MESSAGE_SID,
    MessageStatus: status,
    RawDlrDoneDate: DONE_DATE,
    SmsSid: MESSAGE_SID,
    SmsStatus: status,
    To: number,
    ...extra,
  };
}

// Signed over the address with its query and over the parameters, as Twilio signs: a test changes what it sends after.
function reportRequest({
  query,
  params,
  body = new URLSearchParams(params).toString(),
  signature = signTwilioRequest(`${SIGNED_URL}${query}`, params),
}) {
  return {
    method: 'POST',
    url: `${WEBHOOK_URL}${query}`,
    headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED, [HEADER.X_TWILIO_SIGNATURE]: signature },
    payload: body,
  };
}

function postReport(fastify, id, params) {
  return fastify.inject(reportRequest({ query: toQuery(id), params }));
}

async function readRow(fastify, id) {
  const [row = null] = await readAppRows(fastify, ROW_SQL, { id });

  return row;
}

function readRows(fastify, ids) {
  return mapSeries(ids, (id) => readRow(fastify, id));
}

// What the drain sends until a claim of it comes back short: rows of the other tests of the file wait too.
async function drainAll(fastify, drain = createNotificationDrain()) {
  const { isFull } = await runInApp(fastify, () => drain.drain());

  return isFull
    ? drainAll(fastify, drain)
    : true;
}

// A code texted to a number of its own: the drain sends its SMS, and its row records the sid the receiver gave.
async function textCode(fastify) {
  const device = await signInAs(fastify);
  const number = createNumber();
  const response = await send(fastify, device, { method: 'POST', url: CODE_URL, payload: { phone: number } });

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  const [row] = await readAppRows(fastify, SMS_ROW_SQL, { userId: device.userId, channel: NOTIFICATION_CHANNEL.SMS });

  await drainAll(fastify);

  return { device, number, id: row.id };
}

async function readDelivery(fastify, device) {
  const response = await send(fastify, device, { method: 'GET', url: CODE_URL });

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  return response.json().data.delivery;
}

function readAlerts(alerts, fields) {
  return alerts.requests.map(({ body }) => ({
    title: body.title,
    throttleClass: body.throttleClass,
    error: pick(readBlock(body, 'Error'), fields),
  }));
}

// No Bearer challenge: no token lets a report in.
function assertRefused(response) {
  assertError(response, ERROR_CODE.AUTHENTICATION_ERROR);
  assert.equal(response.headers[HEADER.WWW_AUTHENTICATE], undefined);
}

describe('POST /api/v1/webhooks/twilio', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('takes a delivery report Twilio signed over the address it was given, the id of the row in its query, and every parameter of the form, those the route does not name among them, of the message the row recorded: 204 without a body, delivered_at set and nothing else of the row changed, a log line that names the provider, the row and the message and not the number; GET of the code then tells delivered', async (t) => {
    const { fastify, sink } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const rowBefore = await readRow(fastify, id);
    const response = await postReport(fastify, id, toReport(number, TWILIO_STATUS.DELIVERED));
    const rowAfter = await readRow(fastify, id);

    assertNoContent(response);
    assert.deepEqual(pick(rowBefore, ['status', 'provider', 'provider_message_id']), {
      status: OUTBOX_STATUS.SENT,
      provider: NOTIFICATION_PROVIDER.TWILIO,
      provider_message_id: MESSAGE_SID,
    });
    assert.deepEqual([rowBefore.delivered_at, rowAfter.delivered_at instanceof Date, rowAfter.undelivered_at], [null, true, null]);
    assert.deepEqual(omit(rowAfter, ['delivered_at', 'updated_at']), omit(rowBefore, ['delivered_at', 'updated_at']));
    assert.deepEqual(findLogLines(sink, APPLIED_MESSAGE).map((line) => line.report), [{
      provider: NOTIFICATION_PROVIDER.TWILIO,
      notificationId: id,
      providerMessageId: MESSAGE_SID,
      isDelivered: true,
      reason: null,
    }]);
    assert.equal(JSON.stringify(sink.lines).includes(toDigits(number)), false);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.DELIVERED);
  });

  test('takes a report Twilio signed over the address with its default port written out, as it may sign one', async (t) => {
    const { fastify } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const query = toQuery(id);
    const params = toReport(number, TWILIO_STATUS.DELIVERED);
    const signature = signTwilioRequest(`${SIGNED_URL.replace(TEST_ENV.APP_HOST, `${TEST_ENV.APP_HOST}:${HTTPS_PORT}`)}${query}`, params);

    assertNoContent(await fastify.inject(reportRequest({ query, params, signature })));
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.DELIVERED);
  });

  test('marks a message Twilio reports failed for a reason of the recipient, ErrorCode 30005, as never delivered: 204, undelivered_at set and no alert; GET of the code then tells undeliverable', async (t) => {
    const { fastify, alerts } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const response = await postReport(fastify, id, toReport(number, TWILIO_STATUS.FAILED, { ErrorCode: RECIPIENT_FAILURE_CODE }));
    const row = await readRow(fastify, id);

    await settleAlerts(fastify.redis);

    assertNoContent(response);
    assert.deepEqual([row.delivered_at, row.undelivered_at instanceof Date], [null, true]);
    assert.deepEqual(alerts.requests, []);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.UNDELIVERABLE);
  });

  test('tells a failure of the app that Twilio reports, ErrorCode 30007 of a text the carrier filtered, by one warning alert that names the row, its channel, the provider and the reason, never the number, and marks the message never delivered, which GET of the code then tells', async (t) => {
    const { fastify, alerts } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const response = await postReport(fastify, id, toReport(number, TWILIO_STATUS.UNDELIVERED, { ErrorCode: APP_FAILURE_CODE }));

    await settleAlerts(fastify.redis);

    assertNoContent(response);
    assert.ok((await readRow(fastify, id)).undelivered_at instanceof Date);
    assert.deepEqual(readAlerts(alerts, REPORT_ALERT_FIELDS), [{
      title: APP_FAILURE_TITLE,
      throttleClass: THROTTLE_CLASS.WARNING,
      error: {
        table: 'notifications',
        id,
        channel: NOTIFICATION_CHANNEL.SMS,
        provider: NOTIFICATION_PROVIDER.TWILIO,
        reason: `${TWILIO_STATUS.UNDELIVERED}-${APP_FAILURE_CODE}`,
      },
    }]);
    assert.equal(JSON.stringify(alerts.requests).includes(toDigits(number)), false);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.UNDELIVERABLE);
  });

  test('answers 204 to a report of a status between the first and the last, queued, sending, sent or accepted, and writes nothing: GET of the code still tells sent', async (t) => {
    const { fastify } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const rowBefore = await readRow(fastify, id);
    const responses = await mapSeries(BETWEEN_STATUSES, (status) => postReport(fastify, id, toReport(number, status)));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readRow(fastify, id), rowBefore);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.SENT);
  });

  test('answers 204 to a signed report of a row it does not know, of a row of another channel and of a message another than the one its row recorded, an earlier attempt\'s, and writes nothing: GET of the code still tells sent', async (t) => {
    const { fastify } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const web = uuidv7();

    await readAppRows(fastify, WEB_ROW_SQL, {
      id: web,
      userId: device.userId,
      channel: NOTIFICATION_CHANNEL.WEB,
      type: NOTIFICATION_TYPE.USER_WELCOME,
      status: OUTBOX_STATUS.SENT,
    });

    const rowsBefore = await readRows(fastify, [web, id]);
    const unknown = uuidv7();
    const responses = await mapSeries([
      [unknown, toReport(createNumber(), TWILIO_STATUS.DELIVERED)],
      [web, toReport(createNumber(), TWILIO_STATUS.DELIVERED)],
      [id, toReport(number, TWILIO_STATUS.DELIVERED, { MessageSid: EARLIER_MESSAGE_SID, SmsSid: EARLIER_MESSAGE_SID })],
    ], ([rowId, params]) => postReport(fastify, rowId, params));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readRows(fastify, [unknown, web, id]), [null, ...rowsBefore]);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.SENT);
  });

  test('keeps the first final report of a message: a later one, of the other outcome or of the same, a failure of the app among them, answers 204, changes nothing and tells nobody, so GET of the code still tells what the first said', async (t) => {
    const { fastify, alerts } = await openWebhookApp(t);
    const delivered = await textCode(fastify);
    const undelivered = await textCode(fastify);
    const appFailure = { ErrorCode: APP_FAILURE_CODE };

    await postReport(fastify, delivered.id, toReport(delivered.number, TWILIO_STATUS.DELIVERED));
    await postReport(fastify, undelivered.id, toReport(undelivered.number, TWILIO_STATUS.FAILED, { ErrorCode: RECIPIENT_FAILURE_CODE }));

    const rows = await readRows(fastify, [delivered.id, undelivered.id]);
    const later = [
      [delivered, toReport(delivered.number, TWILIO_STATUS.UNDELIVERED, appFailure)],
      [delivered, toReport(delivered.number, TWILIO_STATUS.DELIVERED)],
      [undelivered, toReport(undelivered.number, TWILIO_STATUS.DELIVERED)],
      [undelivered, toReport(undelivered.number, TWILIO_STATUS.UNDELIVERED, appFailure)],
    ];
    const responses = await mapSeries(later, ([sent, params]) => postReport(fastify, sent.id, params));

    await settleAlerts(fastify.redis);

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readRows(fastify, [delivered.id, undelivered.id]), rows);
    assert.deepEqual(alerts.requests, []);
    assert.deepEqual(await mapSeries([delivered, undelivered], (sent) => readDelivery(fastify, sent.device)), [
      DELIVERY_STATE.DELIVERED,
      DELIVERY_STATE.UNDELIVERABLE,
    ]);
  });

  test('refuses with 401 AUTHENTICATION_ERROR, writing nothing, a report signed with another auth token, one without a signature, one of another account signed with the right token, one with a parameter changed after it was signed and one posted for another row than the one signed: a warn line of each names the provider and holds no signature, and one deduped warning alert tells of them', async (t) => {
    const { fastify, alerts, sink } = await openWebhookApp(t, { alert: { dedupeTtl: LONG_DEDUPE } });
    const [first, second] = await mapSeries(Array.from({ length: 2 }), () => textCode(fastify));
    const query = toQuery(first.id);
    const params = toReport(first.number, TWILIO_STATUS.DELIVERED);
    const foreign = toReport(first.number, TWILIO_STATUS.DELIVERED, { AccountSid: OTHER_ACCOUNT_SID });
    const requests = [
      reportRequest({ query, params, signature: signTwilioRequest(`${SIGNED_URL}${query}`, params, OTHER_AUTH_TOKEN) }),
      { ...reportRequest({ query, params }), headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED } },
      reportRequest({ query, params: foreign }),
      reportRequest({ query, params, body: new URLSearchParams({ ...params, MessageStatus: TWILIO_STATUS.FAILED }).toString() }),
      { ...reportRequest({ query, params }), url: `${WEBHOOK_URL}${toQuery(second.id)}` },
    ];
    const rowsBefore = await readRows(fastify, [first.id, second.id]);
    const responses = await mapSeries(requests, (request) => fastify.inject(request));
    const signatures = requests.map((request) => request.headers?.[HEADER.X_TWILIO_SIGNATURE]).filter(Boolean);

    await settleAlerts(fastify.redis);

    responses.forEach((response) => assertRefused(response));
    assert.deepEqual(await readRows(fastify, [first.id, second.id]), rowsBefore);
    assert.deepEqual(
      findLogLines(sink, REFUSED_MESSAGE).map((line) => [line.level, line.webhook]),
      requests.map(() => [LOG_LEVEL.WARN, { provider: NOTIFICATION_PROVIDER.TWILIO }]),
    );
    assert.deepEqual(alerts.requests.map(({ body }) => [body.title, body.throttleClass, readBlock(body, 'Error').provider]), [
      [REFUSED_TITLE, THROTTLE_CLASS.WARNING, NOTIFICATION_PROVIDER.TWILIO],
    ]);
    [JSON.stringify(sink.lines), JSON.stringify(alerts.requests)].forEach((text) => signatures.forEach((signature) => {
      assert.equal(text.includes(signature), false, `${signature} in ${text}`);
    }));
  });

  test('takes a form alone, the one media type Twilio posts: a signed report posted as JSON answers 415 and writes nothing, and so does a form posted to a route outside the folder of the webhooks, which has no parser of forms', async (t) => {
    const { fastify } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const params = toReport(number, TWILIO_STATUS.DELIVERED);
    const query = toQuery(id);
    const rowBefore = await readRow(fastify, id);
    const json = await fastify.inject({
      method: 'POST',
      url: `${WEBHOOK_URL}${query}`,
      headers: { [HEADER.X_TWILIO_SIGNATURE]: signTwilioRequest(`${SIGNED_URL}${query}`, params) },
      payload: params,
    });
    const form = await send(fastify, device, {
      method: 'POST',
      url: CODE_URL,
      headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED },
      payload: new URLSearchParams({ phone: createNumber() }).toString(),
    });

    [json, form].forEach((response) => assertError(response, ERROR_CODE.UNSUPPORTED_MEDIA_TYPE_ERROR));
    assert.deepEqual(await readRow(fastify, id), rowBefore);
  });

  test('is not there while Twilio has no settings: a signed report answers 404, with Kyivstar alone on as without any provider', async (t) => {
    const { fastify: kyivstarOnly } = await openWebhookApp(t, { sms: { env: KYIVSTAR_TEST_ENV } });
    const silent = await openRouteApp(t, testDb);
    const id = uuidv7();
    const responses = await mapSeries([kyivstarOnly, silent], (app) => postReport(app, id, toReport(createNumber(), TWILIO_STATUS.DELIVERED)));

    responses.forEach((response) => assertNotFound(response));
  });

  test('closes the loop with the send: the SMS of a code goes to Twilio with a StatusCallback to this route that names its row, the drain records the provider and the id Twilio gave the message, and a report of that id signed over that callback marks the row delivered, which GET of the code then tells', async (t) => {
    const { fastify, receiver } = await openWebhookApp(t);
    const { device, number, id } = await textCode(fastify);
    const [sent] = receiver.findRequests(SMS_PATH.TWILIO_MESSAGES).filter((request) => request.body.To === number);
    const callback = sent.body.StatusCallback;
    const row = await readRow(fastify, id);
    const params = toReport(number, TWILIO_STATUS.DELIVERED, { MessageSid: MESSAGE_SID, SmsSid: MESSAGE_SID });
    const response = await fastify.inject(reportRequest({ query: new URL(callback).search, params, signature: signTwilioRequest(callback, params) }));

    assert.equal(callback, `${SIGNED_URL}${toQuery(id)}`);
    assert.deepEqual(pick(row, ['status', 'provider', 'provider_message_id']), {
      status: OUTBOX_STATUS.SENT,
      provider: NOTIFICATION_PROVIDER.TWILIO,
      provider_message_id: MESSAGE_SID,
    });
    assertNoContent(response);
    assert.equal(await readDelivery(fastify, device), DELIVERY_STATE.DELIVERED);
  });
});
