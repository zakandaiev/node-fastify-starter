import { sendAlertCanary } from '#core/alert/canary.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { createRedis } from '#core/redis/index.js';
import { ALERT_CHANNEL } from '#enums/alert-channel.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { answerByDefault, createAlertReceiver, readBlock } from '#root/tests/helper/alert.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { FAST_RECONNECT, REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const CANARY_TITLE = 'Alert canary';
const CANARY_MESSAGE = 'The weekly check of the alert path: a week without this message means that alerts do not arrive';
const NO_CHANNEL_MESSAGE = 'The alert canary has no channel to check: none has its settings (APP_ALERT_*)';

const SLOT = new Date('2026-11-30T09:00:00.000Z');
const NEXT_SLOT = new Date('2026-12-07T09:00:00.000Z');

const THROTTLE_WINDOW = '0.2s';
const THROTTLE_WINDOW_MS = 200;
const LONG_WINDOW = '10s';

// A timer may fire a millisecond before its time, and the wait starts after the attempt that was held back.
const TIMER_SLACK_MS = 5;
const ABORT_AFTER_MS = 50;

const ALL_CHANNELS = Object.freeze(Object.values(ALERT_CHANNEL));
const WEBHOOKS = Object.freeze([ALERT_CHANNEL.WEBHOOK, ALERT_CHANNEL.SLACK, ALERT_CHANNEL.DISCORD]);

// Every channel named points at a receiver of the test. The Redis is never started: the state of dedupe and throttle
// lives in the memory of a client of this test alone.
async function openCanary(t, {
  channels = [ALERT_CHANNEL.WEBHOOK],
  respond = answerByDefault,
  alert = {},
} = {}) {
  const receiver = await createAlertReceiver(t, respond);
  const config = createTestConfig({
    env: channels.reduce((env, name) => ({ ...env, ...receiver.env[name] }), REDIS_DOWN_ENV),
    redis: FAST_RECONNECT,
    alert: { throttleWindow: THROTTLE_WINDOW, ...receiver.config.alert, ...alert },
  });
  const log = createLogger(config.logger);
  const { cache, ...main } = config.redis;
  const redis = createRedis(main, { log, label: 'Canary Redis' });
  const context = createContext({ config, log, redis });

  t.after(() => redis.close());

  function send(options) {
    return runInContext(context, () => sendAlertCanary(options));
  }

  return { receiver, send };
}

function countRequests(receiver, channels) {
  return channels.map((channel) => receiver.findRequests(receiver.paths[channel]).length);
}

describe('sendAlertCanary', () => {
  test('sends one silent alert of its own throttle class to every channel, and counts the channels that delivered it', async (t) => {
    const { receiver, send } = await openCanary(t, { channels: ALL_CHANNELS });

    assert.deepEqual(await send({ slot: SLOT }), { count: ALL_CHANNELS.length });
    assert.deepEqual(countRequests(receiver, ALL_CHANNELS), ALL_CHANNELS.map(() => 1));

    const [webhook] = receiver.findRequests(receiver.paths.webhook);
    const [telegram] = receiver.findRequests(receiver.paths.telegram);

    assert.deepEqual({
      title: webhook.body.title,
      isSilent: webhook.body.isSilent,
      throttleClass: webhook.body.throttleClass,
      error: readBlock(webhook.body, 'Error'),
    }, {
      title: CANARY_TITLE,
      isSilent: true,
      throttleClass: THROTTLE_CLASS.SILENT,
      error: { message: CANARY_MESSAGE },
    });
    assert.equal(telegram.body.disable_notification, true);
  });

  test('sends a slot once: the same slot again counts no channel and sends nothing', async (t) => {
    const { receiver, send } = await openCanary(t, { channels: WEBHOOKS });

    assert.deepEqual(await send({ slot: SLOT }), { count: WEBHOOKS.length });
    assert.deepEqual(await send({ slot: new Date(SLOT.getTime()) }), { count: 0 });
    assert.deepEqual(countRequests(receiver, WEBHOOKS), [1, 1, 1]);
  });

  test('waits for the throttle window another silent alert has taken, and then sends the next slot', async (t) => {
    const { receiver, send } = await openCanary(t);

    await send({ slot: SLOT });

    const { result, durationMs } = await timeIt(() => send({ slot: NEXT_SLOT }));

    assert.deepEqual(result, { count: 1 });
    assert.ok(durationMs >= THROTTLE_WINDOW_MS - TIMER_SLACK_MS, `The canary went after ${durationMs} ms`);
    assert.equal(receiver.requests.length, 2);
  });

  test('stops waiting when its signal aborts, with the reason of the abort, and a signal aborted before sends nothing', async (t) => {
    const { receiver, send } = await openCanary(t, { alert: { throttleWindow: LONG_WINDOW } });
    const controller = new AbortController();
    const reason = new Error('The worker stops');

    await send({ slot: SLOT });

    const sending = send({ slot: NEXT_SLOT, signal: controller.signal });

    await sleep(ABORT_AFTER_MS);
    controller.abort(reason);

    assert.equal(await rejectionOf(sending), reason);
    assert.equal(await rejectionOf(send({ slot: new Date(), signal: AbortSignal.abort(reason) })), reason);
    assert.equal(receiver.requests.length, 1);
  });

  test('fails naming each channel that did not deliver and its reason: those that work have the message', async (t) => {
    const refusals = {};
    const { receiver, send } = await openCanary(t, {
      channels: WEBHOOKS,
      respond: (request) => refusals[request.path] ?? answerByDefault(request),
    });

    refusals[receiver.paths.slack] = { status: 404 };
    refusals[receiver.paths.discord] = { status: 500 };

    const error = await rejectionOf(send({ slot: SLOT }));

    assert.equal(error.constructor, Error);
    assert.equal(error.message, 'The alert canary did not reach every channel: slack (rejected-address), discord (failed)');
    assert.deepEqual(countRequests(receiver, WEBHOOKS), [1, 1, 1]);
  });

  test('fails when no channel has its settings, and asks nothing', async (t) => {
    const { receiver, send } = await openCanary(t, { channels: [] });

    await assert.rejects(send({ slot: SLOT }), { name: 'Error', message: NO_CHANNEL_MESSAGE });
    assert.equal(receiver.requests.length, 0);
  });

  test('refuses a slot that is not a valid Date and a signal that is not an AbortSignal, and sends nothing', async (t) => {
    const { receiver, send } = await openCanary(t);
    const slots = [undefined, null, SLOT.toISOString(), SLOT.getTime(), new Date(Number.NaN), {}];

    await Promise.all(slots.map((slot) => assert.rejects(send({ slot }), {
      name: 'TypeError',
      message: 'sendAlertCanary({ slot, signal }) requires slot to be a valid Date: the start of the slot the canary is for',
    })));
    await assert.rejects(send(), { name: 'TypeError', message: /requires slot to be a valid Date/ });
    await assert.rejects(send({ slot: SLOT, signal: {} }), {
      name: 'TypeError',
      message: 'sendAlertCanary({ slot, signal }) requires signal to be an AbortSignal',
    });
    assert.equal(receiver.requests.length, 0);
  });
});
