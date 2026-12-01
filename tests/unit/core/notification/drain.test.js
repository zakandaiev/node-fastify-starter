import { NOTIFICATION_CHANNELS } from '#core/notification/channels/index.js';
import { readNoticePayload } from '#core/notification/drain.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ADDRESS = 'anna@example.com';
const PHONE = '+380671234567';
const CHAT_ID = '5550001234';

// What the readRecipient() of each channel gives, as the drain hands it to the mark of a refusal.
const RECIPIENTS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: Object.freeze({ id: 'f2a0b1c4-0000-7000-8000-000000000001' }),
  [NOTIFICATION_CHANNEL.EMAIL]: ADDRESS,
  [NOTIFICATION_CHANNEL.SMS]: PHONE,
  [NOTIFICATION_CHANNEL.TELEGRAM]: CHAT_ID,
});

describe('readNoticePayload()', () => {
  test('names the refused address of email, which the user may have changed since, and nothing of another channel: a chat of Telegram never reaches the inbox', () => {
    const payloads = Object.values(NOTIFICATION_CHANNELS).map((channel) => [
      channel.name,
      readNoticePayload(channel, { recipient: RECIPIENTS[channel.name] }),
    ]);

    assert.deepEqual(payloads, [
      [NOTIFICATION_CHANNEL.WEB, {}],
      [NOTIFICATION_CHANNEL.EMAIL, { email: ADDRESS }],
      [NOTIFICATION_CHANNEL.SMS, {}],
      [NOTIFICATION_CHANNEL.TELEGRAM, {}],
    ]);
  });

  test('takes only isAddressNamed: true of a record, whatever key of notify({ to }) it names', () => {
    [{ contact: 'email' }, { contact: 'email', isAddressNamed: 'true' }, { contact: 'email', isAddressNamed: 1 }, {}].forEach((channel) => {
      assert.deepEqual(readNoticePayload(channel, { recipient: ADDRESS }), {}, JSON.stringify(channel));
    });
  });
});
