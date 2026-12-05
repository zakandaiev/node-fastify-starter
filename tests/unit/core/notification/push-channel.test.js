import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { classifyFanOutError, FanOutError, sendToSubscriptions } from '#core/notification/channels/fan-out.js';
import {
  alertChannelFailure,
  alertMissedDevice,
  alertRefusedSubscription,
  CHANNEL_FAILURE,
} from '#core/notification/channels/failure.js';
import { pushChannel } from '#core/notification/channels/push.js';
import { PROVIDER_FAILURE_REASON } from '#core/notification/providers/failure.js';
import { createRedis } from '#core/redis/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
} from '#root/tests/helper/alert.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import {
  createFcmReceiver,
  FCM_TEST_ENV,
  readPushSection,
} from '#root/tests/helper/push.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { mapSeries } from '#utils/async.js';
import { addToDate, convertStringToSeconds, nowUtc } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const { PUSH } = NOTIFICATION_CHANNEL;
const { FCM } = NOTIFICATION_PROVIDER;
const {
  PERMANENT,
  REFUSED,
  TEMPORARY,
  UNKNOWN,
} = CHANNEL_FAILURE;

// A second provider of push, which the registry has not: a fan-out reads its providers from the map it is given.
const OTHER = 'other-push';

const MESSAGE = Object.freeze({ title: 'Telegram linked', body: 'A Telegram chat was linked to your account.', url: '/settings/sessions' });

// What the providers make of a failure of a device, as FCM does: a device that is gone is routine.
const SENT = null;
const GONE = Object.freeze({ kind: PERMANENT, reason: 'unregistered', isRoutine: true });
const MISMATCH = Object.freeze({ kind: PERMANENT, reason: 'sender-id-mismatch' });
const REFUSED_AUTH = Object.freeze({ kind: REFUSED, reason: PROVIDER_FAILURE_REASON.AUTH });
const UNAVAILABLE = Object.freeze({ kind: TEMPORARY, reason: PROVIDER_FAILURE_REASON.UNAVAILABLE });
const RATE_LIMITED = Object.freeze({ kind: TEMPORARY, reason: PROVIDER_FAILURE_REASON.RATE_LIMITED });
const TIMEOUT = Object.freeze({ kind: UNKNOWN, reason: PROVIDER_FAILURE_REASON.TIMEOUT });

const REFUSED_TITLE = 'Notification channel refused the app';
const SUBSCRIPTION_TITLE = 'Notification subscription refused';
const MISSED_TITLE = 'Notification missed a device';
const UNKNOWN_TITLE = 'Notification provider gave no answer';
const RECIPIENT_TITLE = 'Notification refused by its recipient';

const DELETED_MESSAGE = 'A push subscription is deleted: its provider refused it for good';
const DELETE_FAILED_MESSAGE = 'A push subscription its provider refused for good could not be deleted: the next send to it deletes it';

const FAN_OUT_REFUSAL = /^sendToSubscriptions\(channelName, message, subscriptions, \{ row, expiresAt, deleteSubscription, providers \}\) requires /;

const LOG_LEVEL = 'info';
const LIFE_LEFT = '1h';

// A warm process delivers an alert to the local receiver in under the millisecond of NO_THROTTLE, and the throttle then
// holds back the next alert of its class.
const PAST_THROTTLE_MS = 5;

// The longest a fan-out that sent one device after another would keep the first one waiting for the rest.
const QUICK_MS = 1000;

// The seconds a slow machine may take between the moment a test reads the clock and the send.
const SEND_SLACK_SECONDS = 30;

function createRow() {
  return {
    id: uuidv7(),
    userId: uuidv7(),
    type: NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
    channel: PUSH,
    attempts: 1,
    payload: {},
  };
}

function createSubscription(provider = FCM) {
  const token = `device-token:${uuidv7()}`;

  return {
    id: uuidv7(),
    provider,
    token,
    tokenHash: sha256(token),
  };
}

function onDevice(failure, provider = FCM) {
  return { failure, provider };
}

// A provider of push that answers each subscription as the test names it: SENT takes the message, a failure is what its
// classify() makes of the error the send throws.
function createFakeProvider(id, answers, calls) {
  return Object.freeze({
    id,
    channel: PUSH,
    callingCodes: null,
    maxCalls: 1,
    async send(message, subscription, context) {
      calls.push({ message, subscription, context });

      const failure = answers.get(subscription.id);

      if (failure === SENT) {
        return { providerMessageId: null };
      }

      throw Object.assign(new Error(`The provider refused the push: ${failure.reason}`), { failure });
    },
    classify(error) {
      return { ...error.failure };
    },
  });
}

function readAlerts(alerts) {
  return alerts.requests.map((request) => {
    const error = readBlock(request.body, 'Error');

    return {
      title: request.body.title,
      throttleClass: request.body.throttleClass,
      provider: error.provider,
      reason: error.reason,
    };
  });
}

function alertOf(title, throttleClass, { provider = FCM, reason }) {
  return {
    title,
    throttleClass,
    provider,
    reason,
  };
}

function describeError(error) {
  return {
    isFanOut: error instanceof FanOutError,
    kind: error.kind,
    reason: error.reason,
    provider: error.provider,
    isRoutine: error.isRoutine,
  };
}

// The alerts go to a receiver of their own; their dedupe and their throttle live in the memory of a Redis of the test
// alone, never started: no test holds back an alert of another. The log lines of the fan-out are kept.
async function openFanOut(t) {
  const alerts = await createAlertReceiver(t, accept);
  const config = createTestConfig({
    env: { ...REDIS_DOWN_ENV, ...alerts.env.webhook },
    alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE },
  });
  const sink = createLogSink();
  const log = createLogger({ level: LOG_LEVEL, stream: sink.stream });
  const { cache, ...main } = config.redis;
  const redis = createRedis(main, { log, label: 'Alert Redis' });

  t.after(() => redis.close());

  const context = createContext({ config, log, redis });

  function run(fn) {
    return runInContext(context, fn);
  }

  // Each device of the list gets a subscription of its own; the fake providers answer it, and deleteSubscription() is
  // recorded unless the test gives one.
  async function send(devices, { deleteSubscription, providers: makeProviders } = {}) {
    const row = createRow();
    const answers = new Map();
    const calls = [];
    const deleted = [];
    const subscriptions = devices.map(({ failure, provider }) => {
      const subscription = createSubscription(provider);

      answers.set(subscription.id, failure);

      return subscription;
    });
    const providers = makeProviders?.(answers, calls) ?? {
      [FCM]: createFakeProvider(FCM, answers, calls),
      [OTHER]: createFakeProvider(OTHER, answers, calls),
    };

    async function recordDelete(subscription) {
      deleted.push(subscription.id);

      return true;
    }

    const options = {
      row,
      expiresAt: addToDate(nowUtc(), LIFE_LEFT),
      deleteSubscription: deleteSubscription ?? recordDelete,
      providers,
    };

    try {
      const result = await run(() => sendToSubscriptions(PUSH, MESSAGE, subscriptions, options));

      return {
        row,
        subscriptions,
        calls,
        deleted,
        options,
        result,
        error: null,
      };
    } catch (error) {
      return {
        row,
        subscriptions,
        calls,
        deleted,
        options,
        result: null,
        error,
      };
    }
  }

  return {
    alerts,
    sink,
    run,
    send,
  };
}

describe('pushChannel', () => {
  test('is a channel a worker sends, on while a provider of push has its settings, muted by isPushMuted, with no contact, no mark and no reader of an address', () => {
    assert.equal(pushChannel.name, PUSH);
    assert.equal(pushChannel.isImmediate, false);
    assert.equal(pushChannel.mutedField, 'isPushMuted');
    assert.deepEqual(
      [pushChannel.contact, pushChannel.readRecipient, pushChannel.isSendable, pushChannel.markRefused, pushChannel.markDelivered, pushChannel.undeliverableType, pushChannel.isAddressNamed],
      [undefined, undefined, undefined, undefined, undefined, undefined, undefined],
    );
    assert.equal(typeof pushChannel.findRecipient, 'function');
    assert.equal(pushChannel.classify, classifyFanOutError);
    assert.equal(pushChannel.isEnabled(createTestConfig()), false);
    assert.equal(pushChannel.isEnabled(createTestConfig({ env: FCM_TEST_ENV })), true);
  });

  test('sends to each device through FCM with the id of the row for its tag, its type for the data and the end it is given for its life, and names no provider for the row', async (t) => {
    const receiver = await createFcmReceiver(t);
    const config = createTestConfig({ notification: { push: readPushSection(receiver) } });
    const context = createContext({ config, log: createLogger(config.logger) });
    const row = createRow();
    const subscriptions = [createSubscription(), createSubscription()];
    const sent = await runInContext(context, () => pushChannel.send(MESSAGE, subscriptions, { row, expiresAt: addToDate(nowUtc(), LIFE_LEFT) }));
    const messages = receiver.findSends().map((request) => request.body.message);

    assert.deepEqual(sent, { sentCount: subscriptions.length });
    assert.deepEqual(messages.map((message) => message.token).sort(), subscriptions.map((subscription) => subscription.token).sort());
    messages.forEach((message) => {
      const ttlSeconds = Number.parseInt(message.android.ttl, 10);

      assert.deepEqual([message.notification, message.android.notification.tag, message.data.type], [{ title: MESSAGE.title, body: MESSAGE.body }, row.id, row.type]);
      assert.ok(ttlSeconds <= convertStringToSeconds(LIFE_LEFT) && ttlSeconds > convertStringToSeconds(LIFE_LEFT) - SEND_SLACK_SECONDS, message.android.ttl);
    });
  });
});

describe('sendToSubscriptions(): a device and what comes of it', () => {
  test('hands each provider the message, the subscription, its settings, the config, the id and the type of the row and the end of the push', async (t) => {
    const { send } = await openFanOut(t);
    const {
      row,
      subscriptions,
      calls,
      options,
      result,
    } = await send([onDevice(SENT)]);

    assert.deepEqual(result, { sentCount: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, MESSAGE);
    assert.equal(calls[0].subscription, subscriptions[0]);
    assert.deepEqual(
      [calls[0].context.settings, calls[0].context.notificationId, calls[0].context.notificationType, calls[0].context.expiresAt],
      [null, row.id, row.type, options.expiresAt],
    );
    assert.equal(calls[0].context.config.notification.push.ttl, createTestConfig().notification.push.ttl);
  });

  test('sends to every device at once, not one after another', async (t) => {
    const DEVICE_COUNT = 3;
    const { send } = await openFanOut(t);
    const started = [];
    const seen = [];
    const gate = {};
    const allStarted = new Promise((resolve) => {
      gate.open = resolve;
    });

    function makeProviders() {
      return {
        [FCM]: Object.freeze({
          id: FCM,
          channel: PUSH,
          callingCodes: null,
          maxCalls: 1,
          async send(message, subscription) {
            started.push(subscription.id);

            if (started.length === DEVICE_COUNT) {
              gate.open();
            }

            await Promise.race([allStarted, sleep(QUICK_MS)]);
            seen.push(started.length);

            return { providerMessageId: null };
          },
          classify() {
            return UNAVAILABLE;
          },
        }),
      };
    }

    const { result } = await send(Array.from({ length: DEVICE_COUNT }, () => onDevice(SENT)), { providers: makeProviders });

    assert.deepEqual(result, { sentCount: DEVICE_COUNT });
    assert.deepEqual(seen, Array.from({ length: DEVICE_COUNT }, () => DEVICE_COUNT));
  });

  test('takes the message as sent once a device took it: a device that is gone goes quietly, with a line of the log and no alert', async (t) => {
    const { alerts, sink, send } = await openFanOut(t);
    const {
      row,
      subscriptions,
      deleted,
      result,
    } = await send([onDevice(SENT), onDevice(GONE)]);

    assert.deepEqual(result, { sentCount: 1 });
    assert.deepEqual(deleted, [subscriptions[1].id]);
    assert.deepEqual(alerts.requests, []);
    assert.deepEqual(findLogLines(sink, DELETED_MESSAGE).map((line) => [line.subscriptionId, line.provider, line.reason, line.notificationId]), [
      [subscriptions[1].id, FCM, GONE.reason, row.id],
    ]);
  });

  test('cancels the row with no alert when every device is gone: each is deleted, and the failure of the row is routine', async (t) => {
    const { alerts, send, run } = await openFanOut(t);
    const {
      row,
      subscriptions,
      deleted,
      error,
    } = await send([onDevice(GONE), onDevice(GONE)]);
    const failure = classifyFanOutError(error);

    assert.deepEqual(describeError(error), {
      isFanOut: true,
      kind: PERMANENT,
      reason: `${FCM}:${GONE.reason}`,
      provider: FCM,
      isRoutine: true,
    });
    assert.deepEqual(failure, {
      kind: PERMANENT,
      reason: error.reason,
      provider: FCM,
      isRoutine: true,
    });
    assert.deepEqual(deleted.sort(), subscriptions.map((subscription) => subscription.id).sort());
    assert.equal(await run(() => alertChannelFailure(row, failure, error)), false);
    assert.deepEqual(alerts.requests, []);
  });

  test('deletes a subscription its provider refused for good though its device is there, and alerts it as a warning of its own, never as a failure of the app', async (t) => {
    const { alerts, send, run } = await openFanOut(t);
    const {
      row,
      subscriptions,
      deleted,
      error,
    } = await send([onDevice(MISMATCH)]);

    assert.deepEqual(describeError(error), {
      isFanOut: true,
      kind: PERMANENT,
      reason: `${FCM}:${MISMATCH.reason}`,
      provider: FCM,
      isRoutine: true,
    });
    assert.deepEqual(deleted, [subscriptions[0].id]);
    assert.deepEqual(readAlerts(alerts), [alertOf(SUBSCRIPTION_TITLE, THROTTLE_CLASS.WARNING, MISMATCH)]);
    assert.equal(readBlock(alerts.requests[0].body, 'Error').id, row.id);
    assert.equal(await run(() => alertChannelFailure(row, classifyFanOutError(error), error)), false);
    assert.equal(alerts.requests.length, 1);
  });

  test('alerts a refusal of the app at once as a failure, beside a device that took the message too, and keeps the subscription', async (t) => {
    const { alerts, send } = await openFanOut(t);
    const { deleted, result } = await send([onDevice(SENT), onDevice(REFUSED_AUTH)]);

    assert.deepEqual(result, { sentCount: 1 });
    assert.deepEqual(deleted, []);
    assert.deepEqual(readAlerts(alerts), [alertOf(REFUSED_TITLE, THROTTLE_CLASS.FAILURE, REFUSED_AUTH)]);
  });

  test('retries the row as temporary when the app was refused and no device took the message: the refusal was alerted at once, the row is not', async (t) => {
    const { alerts, send, run } = await openFanOut(t);
    const { row, deleted, error } = await send([onDevice(REFUSED_AUTH), onDevice(GONE)]);

    assert.deepEqual(describeError(error), {
      isFanOut: true,
      kind: TEMPORARY,
      reason: [`${FCM}:${REFUSED_AUTH.reason}`, `${FCM}:${GONE.reason}`].join(','),
      provider: FCM,
      isRoutine: false,
    });
    assert.equal(deleted.length, 1);
    assert.deepEqual(readAlerts(alerts), [alertOf(REFUSED_TITLE, THROTTLE_CLASS.FAILURE, REFUSED_AUTH)]);
    assert.equal(await run(() => alertChannelFailure(row, classifyFanOutError(error), error)), false);
  });

  test('warns once of each way a device failed for a while beside one that took the message: that device misses it', async (t) => {
    const { alerts, send } = await openFanOut(t);
    const { deleted, result } = await send([onDevice(UNAVAILABLE), onDevice(SENT), onDevice(UNAVAILABLE)]);

    assert.deepEqual(result, { sentCount: 1 });
    assert.deepEqual(deleted, []);
    assert.deepEqual(readAlerts(alerts), [alertOf(MISSED_TITLE, THROTTLE_CLASS.WARNING, UNAVAILABLE)]);
  });

  test('warns of a device that gave no answer beside one that took the message', async (t) => {
    const { alerts, send } = await openFanOut(t);
    const { result } = await send([onDevice(SENT), onDevice(TIMEOUT)]);

    assert.deepEqual(result, { sentCount: 1 });
    assert.deepEqual(readAlerts(alerts), [alertOf(MISSED_TITLE, THROTTLE_CLASS.WARNING, TIMEOUT)]);
  });

  test('retries the row as unknown when any device gave no answer and none took the message, which the drain alerts as a warning', async (t) => {
    const { alerts, send, run } = await openFanOut(t);
    const { row, error } = await send([onDevice(UNAVAILABLE), onDevice(TIMEOUT), onDevice(GONE)]);
    const failure = classifyFanOutError(error);

    assert.deepEqual(describeError(error), {
      isFanOut: true,
      kind: UNKNOWN,
      reason: [`${FCM}:${TIMEOUT.reason}`, `${FCM}:${UNAVAILABLE.reason}`, `${FCM}:${GONE.reason}`].sort().join(','),
      provider: FCM,
      isRoutine: false,
    });
    assert.deepEqual(alerts.requests, []);
    assert.equal(await run(() => alertChannelFailure(row, failure, error)), true);
    assert.deepEqual(readAlerts(alerts), [alertOf(UNKNOWN_TITLE, THROTTLE_CLASS.WARNING, { reason: error.reason })]);
  });

  test('retries the row as temporary, with no alert, when the devices failed for a while and none took the message', async (t) => {
    const { alerts, send, run } = await openFanOut(t);
    const { row, error } = await send([onDevice(UNAVAILABLE), onDevice(RATE_LIMITED)]);

    assert.equal(error.kind, TEMPORARY);
    assert.equal(error.isRoutine, false);
    assert.equal(await run(() => alertChannelFailure(row, classifyFanOutError(error), error)), false);
    assert.deepEqual(alerts.requests, []);
  });
});

describe('sendToSubscriptions(): the reason of a row no device took', () => {
  test('is the same for one device and for three that failed alike, and for the same failures in another order', async (t) => {
    const { send } = await openFanOut(t);
    const one = await send([onDevice(UNAVAILABLE)]);
    const three = await send([onDevice(UNAVAILABLE), onDevice(UNAVAILABLE), onDevice(UNAVAILABLE)]);
    const mixed = await send([onDevice(RATE_LIMITED), onDevice(UNAVAILABLE)]);
    const reordered = await send([onDevice(UNAVAILABLE), onDevice(RATE_LIMITED), onDevice(UNAVAILABLE)]);

    assert.deepEqual(describeError(three.error), describeError(one.error));
    assert.equal(three.error.message, one.error.message);
    assert.equal(one.error.reason, `${FCM}:${UNAVAILABLE.reason}`);
    assert.deepEqual(describeError(reordered.error), describeError(mixed.error));
    assert.equal(mixed.error.reason, `${FCM}:${RATE_LIMITED.reason},${FCM}:${UNAVAILABLE.reason}`);
  });

  test('names the provider only when every failure is of one, and each pair of a provider and its reason once, in order', async (t) => {
    const { send } = await openFanOut(t);
    const { error } = await send([onDevice(UNAVAILABLE), onDevice(UNAVAILABLE, OTHER), onDevice(RATE_LIMITED, OTHER)]);

    assert.deepEqual(describeError(error), {
      isFanOut: true,
      kind: TEMPORARY,
      reason: `${FCM}:${UNAVAILABLE.reason},${OTHER}:${RATE_LIMITED.reason},${OTHER}:${UNAVAILABLE.reason}`,
      provider: undefined,
      isRoutine: false,
    });
  });

  test('names neither the token nor the message in its error', async (t) => {
    const { send } = await openFanOut(t);
    const { subscriptions, error } = await send([onDevice(GONE), onDevice(TIMEOUT)]);
    const written = JSON.stringify([error.message, error.reason, error.provider]);

    subscriptions.forEach((subscription) => assert.equal(written.includes(subscription.token), false));
    [MESSAGE.title, MESSAGE.body].forEach((text) => assert.equal(written.includes(text), false));
  });
});

describe('sendToSubscriptions(): a delete that fails', () => {
  test('keeps the outcome of the send and writes an error line: a throw would send the message again to the devices that took it', async (t) => {
    const { sink, send } = await openFanOut(t);

    async function failDelete() {
      throw new Error('The database is gone');
    }

    const sent = await send([onDevice(SENT), onDevice(GONE)], { deleteSubscription: failDelete });
    const refused = await send([onDevice(GONE)], { deleteSubscription: failDelete });

    assert.deepEqual(sent.result, { sentCount: 1 });
    assert.equal(refused.error.kind, PERMANENT);
    assert.deepEqual(findLogLines(sink, DELETE_FAILED_MESSAGE).map((line) => line.subscriptionId), [sent.subscriptions[1].id, refused.subscriptions[0].id]);
    assert.deepEqual(findLogLines(sink, DELETED_MESSAGE), []);
  });

  test('writes no line of a delete that found the subscription gone already, as one that registered again since', async (t) => {
    const { sink, send } = await openFanOut(t);
    const { result } = await send([onDevice(SENT), onDevice(GONE)], { deleteSubscription: async () => false });

    assert.deepEqual(result, { sentCount: 1 });
    assert.deepEqual(findLogLines(sink, DELETED_MESSAGE), []);
  });
});

describe('sendToSubscriptions(): refusals', () => {
  test('throws without a fan-out channel, the message, a subscription of a provider of the channel, the row the drain holds and a delete', async (t) => {
    const { run } = await openFanOut(t);
    const row = createRow();
    const subscription = createSubscription();

    async function deleteSubscription() {
      return true;
    }

    const cases = [
      [NOTIFICATION_CHANNEL.SMS, MESSAGE, [subscription], { row, deleteSubscription }],
      [PUSH, null, [subscription], { row, deleteSubscription }],
      [PUSH, MESSAGE, [], { row, deleteSubscription }],
      [PUSH, MESSAGE, null, { row, deleteSubscription }],
      [PUSH, MESSAGE, [createSubscription('apns')], { row, deleteSubscription }],
      [PUSH, MESSAGE, [{ ...subscription, provider: NOTIFICATION_PROVIDER.TWILIO }], { row, deleteSubscription }],
      [PUSH, MESSAGE, [subscription], { row: { ...row, id: 'row' }, deleteSubscription }],
      [PUSH, MESSAGE, [subscription], { row }],
      [PUSH, MESSAGE, [subscription], { row, deleteSubscription, providers: null }],
    ];
    const errors = await mapSeries(cases, (args) => rejectionOf(run(() => sendToSubscriptions(...args))));

    errors.forEach((error, index) => {
      assert.equal(error.name, 'TypeError', String(index));
      assert.match(error.message, FAN_OUT_REFUSAL, String(index));
    });
  });
});

describe('alertChannelFailure()', () => {
  test('tells nothing of a routine failure, whatever its kind, and alerts the same failure that is not routine', async (t) => {
    const { alerts, run } = await openFanOut(t);
    const row = createRow();
    const failures = [
      { ...GONE, provider: FCM },
      { ...TIMEOUT, provider: FCM, isRoutine: true },
      { ...REFUSED_AUTH, provider: FCM, isRoutine: true },
      { kind: PERMANENT, reason: GONE.reason, provider: FCM },
    ];
    const results = await run(() => mapSeries(failures, async (failure) => {
      await sleep(PAST_THROTTLE_MS);

      return alertChannelFailure(row, failure, new Error('Refused'));
    }));

    assert.deepEqual(results, [false, false, false, true]);
    assert.deepEqual(readAlerts(alerts), [alertOf(RECIPIENT_TITLE, THROTTLE_CLASS.WARNING, GONE)]);
  });
});

describe('alertRefusedSubscription() and alertMissedDevice()', () => {
  test('warn once for the channel, the provider and the reason, whatever row it was, and again for another reason', async (t) => {
    const { alerts, run } = await openFanOut(t);
    const calls = [
      [alertRefusedSubscription, MISMATCH],
      [alertRefusedSubscription, MISMATCH],
      [alertMissedDevice, UNAVAILABLE],
      [alertMissedDevice, UNAVAILABLE],
      [alertMissedDevice, TIMEOUT],
    ];

    await run(() => mapSeries(calls, async ([alertFailure, failure]) => {
      await sleep(PAST_THROTTLE_MS);

      return alertFailure(createRow(), { ...failure, provider: FCM }, new Error('Refused'));
    }));

    assert.deepEqual(readAlerts(alerts), [
      alertOf(SUBSCRIPTION_TITLE, THROTTLE_CLASS.WARNING, MISMATCH),
      alertOf(MISSED_TITLE, THROTTLE_CLASS.WARNING, UNAVAILABLE),
      alertOf(MISSED_TITLE, THROTTLE_CLASS.WARNING, TIMEOUT),
    ]);
  });
});
