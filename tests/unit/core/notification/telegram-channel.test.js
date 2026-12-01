import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { isSendableRecipient } from '#core/notification/channels/index.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { classifyChainError, ProviderChainError } from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { accept, createAlertReceiver, NO_THROTTLE } from '#root/tests/helper/alert.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import {
  BOT_API_MESSAGE_ID,
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
  TELEGRAM_BOT_ENV,
} from '#root/tests/helper/telegram.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CHAT_ID = 5550001234;
const OTHER_CHAT_ID = 5550004321;
const LINKED_AT = new Date('2026-11-01T09:00:00.000Z');
const BLOCKED_AT = new Date('2026-11-20T09:00:00.000Z');
const LINKED = Object.freeze({ telegramChatId: CHAT_ID, telegramLinkedAt: LINKED_AT, telegramUndeliverableAt: null });

// The largest id Telegram gives a user: 52 significant bits, a safe integer of JavaScript.
const LARGEST_CHAT_ID = (2 ** 52) - 1;

const CONFIG = createTestConfig();
const BOT_CONFIG = createTestConfig({ env: TELEGRAM_BOT_ENV });

function createRow() {
  return {
    id: uuidv7(),
    userId: uuidv7(),
    type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
    channel: NOTIFICATION_CHANNEL.TELEGRAM,
    attempts: 1,
    payload: {},
  };
}

// The alerts of a refusal go to a receiver of their own; without Redis in the context they are deduped in memory.
async function openBot(t, respond) {
  const receiver = await createBotApiReceiver(t, respond);
  const alerts = await createAlertReceiver(t, accept);
  const config = createTestConfig({
    env: alerts.env.webhook,
    alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE },
    notification: { telegram: readTelegramSection(receiver) },
  });
  const context = createContext({ config, log: createLogger(config.logger) });

  function send(recipient = String(CHAT_ID)) {
    return runInContext(context, () => telegramChannel.send({ text: 'Text' }, recipient, { row: createRow() }));
  }

  return { receiver, alerts, send };
}

describe('telegramChannel: the record', () => {
  test('is a channel a worker sends, under its name, classified by its chain of providers', () => {
    assert.equal(telegramChannel.name, NOTIFICATION_CHANNEL.TELEGRAM);
    assert.equal(telegramChannel.isImmediate, false);
    assert.equal(telegramChannel.classify, classifyChainError);
    assert.equal(Object.isFrozen(telegramChannel), true);
  });

  test('names "telegramChatId" the key of notify({ to }) for a chat of its own, and names no chat in the notice of a mark', () => {
    assert.equal(telegramChannel.contact, 'telegramChatId');
    assert.equal(telegramChannel.isAddressNamed, undefined);
  });

  test('names isTelegramMuted the flag of the user that silences it', () => {
    assert.equal(telegramChannel.mutedField, 'isTelegramMuted');
  });

  test('marks a chat that refused for good, with the notice of user.telegram_undeliverable, and has no markDelivered: a marked chat gets nothing to deliver', () => {
    assert.equal(typeof telegramChannel.markRefused, 'function');
    assert.equal(telegramChannel.markDelivered, undefined);
    assert.equal(telegramChannel.undeliverableType, NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE);
  });

  test('has no isSendable(): every chat it reads is one the bot may write to', () => {
    assert.equal(telegramChannel.isSendable, undefined);
    assert.equal(isSendableRecipient(telegramChannel, String(CHAT_ID), BOT_CONFIG), true);
  });
});

describe('telegramChannel.isEnabled()', () => {
  test('is on with the bot of the env, which its failover names, and off without it', () => {
    const unlisted = createTestConfig({ env: TELEGRAM_BOT_ENV, notification: { telegram: { ...BOT_CONFIG.notification.telegram, failover: [] } } });

    assert.equal(telegramChannel.isEnabled(BOT_CONFIG), true);
    assert.equal(telegramChannel.isEnabled(CONFIG), false);
    assert.equal(telegramChannel.isEnabled(unlisted), false);
  });
});

describe('telegramChannel.readRecipient()', () => {
  test('has the linked chat for its recipient, as the text sendMessage takes for chat_id', () => {
    assert.equal(telegramChannel.readRecipient(LINKED), String(CHAT_ID));
    assert.equal(telegramChannel.readRecipient({ ...LINKED, telegramChatId: LARGEST_CHAT_ID }), '4503599627370495');
  });

  test('has none while the user blocked the bot: the mark holds back every message until they unblock it or link a chat again', () => {
    assert.equal(telegramChannel.readRecipient({ ...LINKED, telegramUndeliverableAt: BLOCKED_AT }), null);
  });

  test('has none without a linked chat, or with an id that is no id of a chat', () => {
    const users = [
      { ...LINKED, telegramChatId: null },
      { telegramLinkedAt: LINKED_AT },
      { ...LINKED, telegramChatId: 0 },
      { ...LINKED, telegramChatId: -1001234567890 },
      { ...LINKED, telegramChatId: 1.5 },
      { ...LINKED, telegramChatId: String(CHAT_ID) },
      { ...LINKED, telegramChatId: 2 ** 53 },
      { email: 'anna@example.com', emailVerifiedAt: LINKED_AT },
      null,
      undefined,
    ];

    users.forEach((user) => assert.equal(telegramChannel.readRecipient(user), null, JSON.stringify(user)));
  });

  test('takes a chat of its own over the linked one, as notify() names it, a number, and as the drain reads it back, the text of one', () => {
    const users = [LINKED, { ...LINKED, telegramUndeliverableAt: BLOCKED_AT }, { telegramChatId: null }, null];

    users.forEach((user) => {
      assert.equal(telegramChannel.readRecipient(user, OTHER_CHAT_ID), String(OTHER_CHAT_ID), JSON.stringify(user));
      assert.equal(telegramChannel.readRecipient(user, String(OTHER_CHAT_ID)), String(OTHER_CHAT_ID), JSON.stringify(user));
    });
    assert.equal(telegramChannel.readRecipient(null, LARGEST_CHAT_ID), '4503599627370495');
    assert.equal(telegramChannel.readRecipient(null, '4503599627370495'), '4503599627370495');
  });

  test('has no recipient for a chat of its own that is no id of a private chat, or a text of one in any form but its own, and never falls back to the linked one', () => {
    const addresses = [
      0,
      '0',
      -1,
      '-1',
      -1001234567890,
      '-1001234567890',
      1.5,
      '1.5',
      2 ** 53,
      '9007199254740993',
      '',
      '   ',
      'chat',
      ` ${OTHER_CHAT_ID}`,
      '1e9',
      true,
      {},
      [OTHER_CHAT_ID],
      Number.NaN,
      '5550001234.9999999999999',
      '5550001234.0000001',
      '0.99999999999999999',
      '5550001234.0',
      '05550001234',
    ];

    addresses.forEach((address) => {
      assert.equal(telegramChannel.readRecipient(LINKED, address), null, JSON.stringify(address));
      assert.equal(telegramChannel.readRecipient(null, address), null, JSON.stringify(address));
    });
  });

  test('takes null and an address left out for no chat of its own: the linked chat alone', () => {
    assert.equal(telegramChannel.readRecipient(LINKED, null), String(CHAT_ID));
    assert.equal(telegramChannel.readRecipient(LINKED, undefined), String(CHAT_ID));
    assert.equal(telegramChannel.readRecipient({ ...LINKED, telegramUndeliverableAt: BLOCKED_AT }, null), null);
    assert.equal(telegramChannel.readRecipient(null, null), null);
  });
});

describe('telegramChannel.send()', () => {
  test('sends through the provider of its failover to the chat and resolves with the provider and its id of the message', async (t) => {
    const { receiver, send } = await openBot(t);
    const sent = await send();
    const [request] = receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE);

    assert.deepEqual(sent, { provider: NOTIFICATION_PROVIDER.TELEGRAM, providerMessageId: String(BOT_API_MESSAGE_ID) });
    assert.equal(receiver.requests.length, 1);
    assert.equal(request.body.chat_id, String(CHAT_ID));
  });

  test('fails for good when the user blocked the bot: the chain names the provider and the reason, and no alert of the app is sent', async (t) => {
    const { alerts, send } = await openBot(t, () => BOT_API_REFUSALS.BLOCKED);
    const error = await rejectionOf(send());

    assert.equal(error instanceof ProviderChainError, true);
    assert.deepEqual(telegramChannel.classify(error), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'blocked', provider: NOTIFICATION_PROVIDER.TELEGRAM });
    assert.deepEqual(alerts.requests, []);
  });

  test('fails for a time after a refusal of the app, which is alerted at once: the drain retries what a fix of the settings ends', async (t) => {
    const { alerts, send } = await openBot(t, () => BOT_API_REFUSALS.UNAUTHORIZED);
    const error = await rejectionOf(send());

    assert.deepEqual(telegramChannel.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'telegram:auth', provider: undefined });
    assert.deepEqual(alerts.requests.map((request) => request.body.title), ['Notification channel refused the app']);
  });

  test('fails for a time without a reason while the channel is off: no provider takes the chat', async () => {
    const context = createContext({ config: CONFIG, log: createLogger(CONFIG.logger) });
    const error = await rejectionOf(runInContext(context, () => telegramChannel.send({ text: 'Text' }, String(CHAT_ID), { row: createRow() })));

    assert.equal(error instanceof ProviderChainError, true);
    assert.deepEqual(telegramChannel.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: null, provider: undefined });
  });
});
