import { emailChannel } from '#core/notification/channels/email.js';
import { NOTIFICATION_CHANNELS } from '#core/notification/channels/index.js';
import { pushChannel } from '#core/notification/channels/push.js';
import { smsChannel } from '#core/notification/channels/sms.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { webChannel } from '#core/notification/channels/web.js';
import { readNoticePayload, readRowEnd } from '#core/notification/drain.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import {
  addToDate,
  isPast,
  nowUtc,
  toDate,
  toUtcIso,
} from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ADDRESS = 'anna@example.com';
const PHONE = '+380671234567';
const CHAT_ID = '5550001234';

// What the recipient of each channel is, as the drain hands it to the mark of a refusal: push finds its devices.
const RECIPIENTS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: Object.freeze({ id: 'f2a0b1c4-0000-7000-8000-000000000001' }),
  [NOTIFICATION_CHANNEL.EMAIL]: ADDRESS,
  [NOTIFICATION_CHANNEL.SMS]: PHONE,
  [NOTIFICATION_CHANNEL.TELEGRAM]: CHAT_ID,
  [NOTIFICATION_CHANNEL.PUSH]: Object.freeze([Object.freeze({ id: '01930000-0000-7000-8000-000000000001', provider: 'fcm' })]),
});

const CONFIG = createTestConfig();
const PUSH_TTL = CONFIG.notification.push.ttl;

// Far from the moment on either side of the life of a push: the drain compares the end with the clock of its host.
const MARGIN = '1h';
const BEFORE_MARGIN = '-1h';

const OTHER_CHANNELS = Object.freeze([webChannel, emailChannel, smsChannel, telegramChannel]);

function createRow({ createdAt = nowUtc(), expiresAt } = {}) {
  return {
    createdAt,
    payload: expiresAt === undefined
      ? {}
      : { expiresAt: toUtcIso(expiresAt) },
  };
}

describe('readNoticePayload()', () => {
  test('names the refused address of email, which the user may have changed since, and nothing of another channel: a chat of Telegram never reaches the inbox, a device is no address', () => {
    const payloads = Object.values(NOTIFICATION_CHANNELS).map((channel) => [
      channel.name,
      readNoticePayload(channel, { recipient: RECIPIENTS[channel.name] }),
    ]);

    assert.deepEqual(payloads, [
      [NOTIFICATION_CHANNEL.WEB, {}],
      [NOTIFICATION_CHANNEL.EMAIL, { email: ADDRESS }],
      [NOTIFICATION_CHANNEL.SMS, {}],
      [NOTIFICATION_CHANNEL.TELEGRAM, {}],
      [NOTIFICATION_CHANNEL.PUSH, {}],
    ]);
  });

  test('takes only isAddressNamed: true of a record, whatever key of notify({ to }) it names', () => {
    [{ contact: 'email' }, { contact: 'email', isAddressNamed: 'true' }, { contact: 'email', isAddressNamed: 1 }, {}].forEach((channel) => {
      assert.deepEqual(readNoticePayload(channel, { recipient: ADDRESS }), {}, JSON.stringify(channel));
    });
  });
});

describe('readRowEnd()', () => {
  test('ends a row of push config.notification.push.ttl after the row was made, or at the end its payload names when that comes first', () => {
    const createdAt = nowUtc();
    const lifeEnd = addToDate(createdAt, PUSH_TTL);
    const sooner = addToDate(lifeEnd, BEFORE_MARGIN);
    const later = addToDate(lifeEnd, MARGIN);

    assert.deepEqual(readRowEnd(pushChannel, createRow({ createdAt }), CONFIG), lifeEnd);
    assert.deepEqual(readRowEnd(pushChannel, createRow({ createdAt, expiresAt: sooner }), CONFIG), sooner);
    assert.deepEqual(readRowEnd(pushChannel, createRow({ createdAt, expiresAt: later }), CONFIG), lifeEnd);
    assert.deepEqual(readRowEnd(pushChannel, { createdAt, payload: { expiresAt: 'tomorrow' } }, CONFIG), lifeEnd);
  });

  test('ends a row of another channel at the end its payload names alone, and never without one it can read, however old the row', () => {
    const createdAt = addToDate(addToDate(nowUtc(), `-${PUSH_TTL}`), BEFORE_MARGIN);
    const expiresAt = addToDate(nowUtc(), MARGIN);

    OTHER_CHANNELS.forEach((channel) => {
      assert.equal(readRowEnd(channel, createRow({ createdAt }), CONFIG), null, channel.name);
      assert.deepEqual(readRowEnd(channel, createRow({ createdAt, expiresAt }), CONFIG), toDate(toUtcIso(expiresAt)), channel.name);
      assert.equal(readRowEnd(channel, { createdAt, payload: { expiresAt: 'tomorrow' } }, CONFIG), null, channel.name);
      assert.equal(readRowEnd(channel, { createdAt, payload: null }, CONFIG), null, channel.name);
    });
  });

  test('puts a row of push made longer ago than its life past its end, so the drain cancels it as expired, while a row of another channel made then still goes', () => {
    const old = createRow({ createdAt: addToDate(addToDate(nowUtc(), `-${PUSH_TTL}`), BEFORE_MARGIN) });
    const recent = createRow({ createdAt: addToDate(addToDate(nowUtc(), `-${PUSH_TTL}`), MARGIN) });

    assert.equal(isPast(readRowEnd(pushChannel, old, CONFIG)), true);
    assert.equal(isPast(readRowEnd(pushChannel, recent, CONFIG)), false);
    OTHER_CHANNELS.forEach((channel) => assert.equal(isPast(readRowEnd(channel, old, CONFIG)), false, channel.name));
  });
});
