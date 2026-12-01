import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { applyDeliveryReport } from '#core/notification/report.js';
import {
  claimRows,
  completeRow,
  insertOutboxRow,
  OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH,
} from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import {
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const { NOTIFICATIONS } = OUTBOX_QUEUE;
const { EMAIL, SMS } = NOTIFICATION_CHANNEL;
const { KYIVSTAR, TWILIO } = NOTIFICATION_PROVIDER;
const VERIFY_PHONE = NOTIFICATION_TYPE.USER_VERIFY_PHONE;
const FILTER = Object.freeze({ types: [VERIFY_PHONE], channels: [SMS] });

const PAYLOAD = Object.freeze({ secret: Object.freeze({ code: '012345', recipient: '+380671234567' }), ttlMinutes: 10 });

// The message the drain records and every report names unless a test says otherwise, and one of an earlier attempt.
const DELIVERY = Object.freeze({ provider: TWILIO, providerMessageId: `SM${'0123456789abcdef'.repeat(2)}` });
const EARLIER_MESSAGE_ID = `SM${'fedcba9876543210'.repeat(2)}`;

// A phone that cannot be reached is a failure of the recipient; a text the carrier filtered is one of the app.
const RECIPIENT_FAILURE = 'undelivered-30003';
const APP_FAILURE = 'failed-30007';

const APPLIED_MESSAGE = 'Delivery report applied';
const IGNORED_MESSAGE = 'Delivery report ignored: no row of it waits for one';
const APP_FAILURE_MESSAGE = 'The provider could not deliver a message for a reason of the app: its settings or its texts need a person';
const SIGNATURE_REFUSAL = /^applyDeliveryReport\(\{ provider, channel, notificationId, providerMessageId, isDelivered, reason, isAppFailure \}\) requires/;

const SHORT_DEDUPE = '0.001s';

// An alert that waited for its channel would wait for all of it: the receiver of the test never answers.
const ALERT_SEND_TIMEOUT = '10s';
const UNHELD_MS = convertStringToMs(ALERT_SEND_TIMEOUT) / 2;

const DELIVERY_FIELDS = Object.freeze(['status', 'provider', 'provider_message_id', 'delivered_at', 'undelivered_at']);

const user = { id: null };

if (!testDb.skip) {
  before(async () => {
    await up();
    user.id = uuidv7();
    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: user.id });
  });

  beforeEach(() => testDb.readRows('DELETE FROM notifications'));
}

// The context of the route a provider posts its reports to: the alerts to the receiver of the test, the lines of the log
// to the sink of the test.
function openApp(t, { receiver = null, sink = null } = {}) {
  return testDb.open({
    env: receiver?.env.webhook,
    alert: {
      ...receiver?.config.alert,
      throttleWindow: NO_THROTTLE,
      dedupeTtl: SHORT_DEDUPE,
      sendTimeout: ALERT_SEND_TIMEOUT,
    },
    logger: sink
      ? { level: 'info', stream: sink.stream }
      : {},
  }, t);
}

function insertRow(app, { type = VERIFY_PHONE, channel = SMS, isDone = false } = {}) {
  return app.run(() => withTransaction(() => insertOutboxRow(NOTIFICATIONS, {
    userId: user.id,
    type,
    channel,
    payload: PAYLOAD,
    isDone,
  })));
}

// The sms row as a worker holds it while the provider takes the message: claimed, its send not recorded yet.
async function insertHeldRow(app) {
  await insertRow(app);

  const { rows: [row] } = await app.run(() => claimRows(NOTIFICATIONS, { filter: FILTER, limit: 1 }));

  return row;
}

// The sms row once the drain has recorded its send with the provider that took it.
async function insertSentRow(app) {
  const row = await insertHeldRow(app);

  assert.equal(await app.run(() => completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.SENT, delivery: DELIVERY })), true);

  return row.id;
}

// A report as the webhook of a provider gives it: delivered, of the message of DELIVERY, unless the test says otherwise.
function report(app, notificationId, overrides = {}) {
  return app.run(() => applyDeliveryReport({
    provider: DELIVERY.provider,
    channel: SMS,
    notificationId,
    providerMessageId: DELIVERY.providerMessageId,
    isDelivered: true,
    reason: null,
    isAppFailure: false,
    ...overrides,
  }));
}

async function readDelivery(id) {
  const [row] = await testDb.readRows(`SELECT ${DELIVERY_FIELDS.join(', ')} FROM notifications WHERE id = :id`, { id });

  return row;
}

function readNow(app) {
  return app.run(() => now());
}

function assertBetween(moment, from, to, what) {
  assert.ok(moment >= from && moment <= to, `${what}: ${moment?.toISOString()} is outside ${from.toISOString()}..${to.toISOString()}`);
}

function readReports(sink, message) {
  return findLogLines(sink, message).map((line) => line.report);
}

describe('applyDeliveryReport: the moment it writes', { skip: testDb.skip }, () => {
  test('a report that the message reached its recipient writes delivered_at once, by the clock of the database, and leaves the rest of the row as the drain wrote it; a repeat of it changes nothing', async (t) => {
    const app = openApp(t);
    const id = await insertSentRow(app);
    const atStart = await readNow(app);
    const isApplied = await report(app, id);
    const atEnd = await readNow(app);
    const delivered = await readDelivery(id);
    const isRepeatApplied = await report(app, id);

    assert.deepEqual([isApplied, isRepeatApplied], [true, false]);
    assert.deepEqual(pick(delivered, ['status', 'provider', 'provider_message_id', 'undelivered_at']), {
      status: OUTBOX_STATUS.SENT,
      provider: DELIVERY.provider,
      provider_message_id: DELIVERY.providerMessageId,
      undelivered_at: null,
    });
    assertBetween(delivered.delivered_at, atStart, atEnd, 'delivered_at');
    assert.deepEqual(await readDelivery(id), delivered);
  });

  test('a report that the message never will reach its recipient writes undelivered_at once and leaves delivered_at empty', async (t) => {
    const app = openApp(t);
    const id = await insertSentRow(app);
    const atStart = await readNow(app);
    const isApplied = await report(app, id, { isDelivered: false, reason: RECIPIENT_FAILURE });
    const atEnd = await readNow(app);
    const undelivered = await readDelivery(id);

    assert.equal(isApplied, true);
    assert.deepEqual(pick(undelivered, ['status', 'delivered_at']), { status: OUTBOX_STATUS.SENT, delivered_at: null });
    assertBetween(undelivered.undelivered_at, atStart, atEnd, 'undelivered_at');
  });

  test('the first final report wins: a report of either kind after it changes nothing', async (t) => {
    const app = openApp(t);
    const undeliveredId = await insertSentRow(app);
    const deliveredId = await insertSentRow(app);
    const first = await mapSeries([
      [undeliveredId, { isDelivered: false, reason: RECIPIENT_FAILURE }],
      [deliveredId, {}],
    ], ([id, overrides]) => report(app, id, overrides));
    const written = await Promise.all([undeliveredId, deliveredId].map((id) => readDelivery(id)));
    const later = await mapSeries([
      [undeliveredId, {}],
      [undeliveredId, { isDelivered: false, reason: RECIPIENT_FAILURE }],
      [deliveredId, { isDelivered: false, reason: RECIPIENT_FAILURE }],
      [deliveredId, {}],
    ], ([id, overrides]) => report(app, id, overrides));

    assert.deepEqual(first, [true, true]);
    assert.deepEqual(later, [false, false, false, false]);
    assert.deepEqual(written.map((row) => [row.delivered_at === null, row.undelivered_at === null]), [[true, false], [false, true]]);
    assert.deepEqual(await Promise.all([undeliveredId, deliveredId].map((id) => readDelivery(id))), written);
  });

  test('a report that comes before the drain has recorded the send lands on the row the worker holds with the provider and the message it names; the send recorded after it keeps a report of that message, and clears one of another message, an earlier attempt\'s, whose row then takes the report of the message recorded', async (t) => {
    const app = openApp(t);
    const same = await insertHeldRow(app);
    const earlier = await insertHeldRow(app);
    const applied = await mapSeries([
      [same, {}],
      [earlier, { providerMessageId: EARLIER_MESSAGE_ID, isDelivered: false, reason: RECIPIENT_FAILURE }],
    ], ([row, overrides]) => report(app, row.id, overrides));
    const held = await mapSeries([same, earlier], (row) => readDelivery(row.id));
    const recorded = await app.run(() => mapSeries([same, earlier], (row) => completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.SENT, delivery: DELIVERY })));
    const rows = await mapSeries([same, earlier], (row) => readDelivery(row.id));
    const isLaterApplied = await report(app, earlier.id);

    assert.deepEqual([...applied, ...recorded, isLaterApplied], [true, true, true, true, true]);
    assert.deepEqual(held.map((row) => [row.status, row.provider, row.provider_message_id, row.delivered_at instanceof Date, row.undelivered_at instanceof Date]), [
      [OUTBOX_STATUS.PROCESSING, DELIVERY.provider, DELIVERY.providerMessageId, true, false],
      [OUTBOX_STATUS.PROCESSING, DELIVERY.provider, EARLIER_MESSAGE_ID, false, true],
    ]);
    assert.deepEqual(rows, [
      {
        status: OUTBOX_STATUS.SENT,
        provider: DELIVERY.provider,
        provider_message_id: DELIVERY.providerMessageId,
        delivered_at: held[0].delivered_at,
        undelivered_at: null,
      },
      {
        status: OUTBOX_STATUS.SENT,
        provider: DELIVERY.provider,
        provider_message_id: DELIVERY.providerMessageId,
        delivered_at: null,
        undelivered_at: null,
      },
    ]);
    assert.ok((await readDelivery(earlier.id)).delivered_at instanceof Date);
  });

  test('a report of another provider or of another message than the ones the row recorded changes nothing and is logged as ignored with what it named; a report that names no message is taken for the message recorded', async (t) => {
    const sink = createLogSink();
    const app = openApp(t, { sink });
    const id = await insertSentRow(app);
    const sent = await readDelivery(id);
    const ignored = await mapSeries([{ provider: KYIVSTAR }, { providerMessageId: EARLIER_MESSAGE_ID }], (overrides) => report(app, id, overrides));
    const unchanged = await readDelivery(id);
    const isApplied = await report(app, id, { providerMessageId: null });
    const delivered = await readDelivery(id);

    assert.deepEqual([...ignored, isApplied], [false, false, true]);
    assert.deepEqual(unchanged, sent);
    assert.deepEqual(pick(delivered, ['status', 'provider', 'provider_message_id', 'undelivered_at']), {
      status: OUTBOX_STATUS.SENT,
      provider: DELIVERY.provider,
      provider_message_id: DELIVERY.providerMessageId,
      undelivered_at: null,
    });
    assert.ok(delivered.delivered_at instanceof Date, `${delivered.delivered_at}`);
    assert.deepEqual(readReports(sink, IGNORED_MESSAGE).map((line) => [line.provider, line.providerMessageId]), [
      [KYIVSTAR, DELIVERY.providerMessageId],
      [DELIVERY.provider, EARLIER_MESSAGE_ID],
    ]);
  });

  test('a report of a row of another channel, or of a row that is gone, changes nothing and is logged as ignored; one applied is logged as such, each with its provider, row, message and outcome alone', async (t) => {
    const sink = createLogSink();
    const app = openApp(t, { sink });
    const emailId = await insertRow(app, { type: NOTIFICATION_TYPE.USER_VERIFY_EMAIL, channel: EMAIL, isDone: true });
    const goneId = await insertSentRow(app);
    const smsId = await insertSentRow(app);

    await testDb.readRows('DELETE FROM notifications WHERE id = :id', { id: goneId });

    const results = await mapSeries([emailId, goneId, smsId], (id) => report(app, id, { isDelivered: false, reason: RECIPIENT_FAILURE }));

    function describeReport(notificationId) {
      return {
        provider: TWILIO,
        notificationId,
        providerMessageId: DELIVERY.providerMessageId,
        isDelivered: false,
        reason: RECIPIENT_FAILURE,
      };
    }

    assert.deepEqual(results, [false, false, true]);
    assert.deepEqual(pick(await readDelivery(emailId), ['status', 'delivered_at', 'undelivered_at']), { status: OUTBOX_STATUS.SENT, delivered_at: null, undelivered_at: null });
    assert.deepEqual(readReports(sink, IGNORED_MESSAGE), [describeReport(emailId), describeReport(goneId)]);
    assert.deepEqual(readReports(sink, APPLIED_MESSAGE), [describeReport(smsId)]);
  });
});

describe('applyDeliveryReport: the alert of a failure of the app', { skip: testDb.skip }, () => {
  test('a failure the provider names as one of the app is told once as a warning of its provider and reason, without waiting for the channels of the alerts; a failure of the recipient and a report that changes nothing tell nobody', async (t) => {
    const receiver = await createAlertReceiver(t, () => ({ isHanging: true }));
    const app = openApp(t, { receiver });
    const recipientId = await insertSentRow(app);
    const appId = await insertSentRow(app);
    const ignoredId = uuidv7();

    const quiet = await mapSeries([
      [recipientId, { isDelivered: false, reason: RECIPIENT_FAILURE, isAppFailure: false }],
      [ignoredId, { isDelivered: false, reason: APP_FAILURE, isAppFailure: true }],
    ], ([id, overrides]) => report(app, id, overrides));
    const { result, durationMs } = await timeIt(() => report(app, appId, { isDelivered: false, reason: APP_FAILURE, isAppFailure: true }));

    await waitFor(() => receiver.requests.length > 0, 'the alert');

    const [message] = receiver.requests.map((request) => request.body);

    assert.deepEqual([...quiet, result], [true, false, true]);
    assert.ok(durationMs < UNHELD_MS, `${durationMs} ms`);
    assert.deepEqual(readTitles(receiver), ['Notification provider reported a failure of the app']);
    assert.equal(message.throttleClass, 'warning');
    assert.deepEqual(readBlock(message, 'Error'), {
      message: APP_FAILURE_MESSAGE,
      table: NOTIFICATIONS.table,
      id: appId,
      channel: SMS,
      provider: TWILIO,
      reason: APP_FAILURE,
    });
  });
});

describe('applyDeliveryReport: refusals', { skip: testDb.skip }, () => {
  test('refuses with a TypeError, before any statement, a report without its provider, its channel, the UUID of its row, the id of its message as its column holds it or null, whether it was delivered, a reason or null, or whether the failure is the app\'s', async (t) => {
    const app = openApp(t);
    const id = await insertSentRow(app);
    const valid = {
      provider: TWILIO,
      channel: SMS,
      notificationId: id,
      providerMessageId: DELIVERY.providerMessageId,
      isDelivered: true,
      reason: null,
      isAppFailure: false,
    };
    const refusals = [
      undefined,
      { ...valid, provider: '' },
      { ...valid, provider: undefined },
      { ...valid, channel: undefined },
      { ...valid, notificationId: 'SM0123456789abcdef' },
      { ...valid, notificationId: undefined },
      { ...valid, providerMessageId: '' },
      { ...valid, providerMessageId: 42 },
      { ...valid, providerMessageId: 'k'.repeat(OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH + 1) },
      { ...valid, isDelivered: 'delivered' },
      { ...valid, reason: '' },
      { ...valid, reason: 30007 },
      { ...valid, reason: undefined },
      { ...valid, isAppFailure: 'yes' },
      { ...valid, isAppFailure: undefined },
    ];

    await mapSeries(refusals, (input) => assert.rejects(app.run(() => applyDeliveryReport(input)), typeErrorOf(SIGNATURE_REFUSAL)));

    assert.deepEqual(pick(await readDelivery(id), ['delivered_at', 'undelivered_at']), { delivered_at: null, undelivered_at: null });
  });
});
