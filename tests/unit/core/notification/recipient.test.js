import { ACCOUNT_FIELDS } from '#core/auth/user.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { emailChannel } from '#core/notification/channels/email.js';
import { NOTIFICATION_CHANNELS } from '#core/notification/channels/index.js';
import { pushChannel } from '#core/notification/channels/push.js';
import { smsChannel } from '#core/notification/channels/sms.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { webChannel } from '#core/notification/channels/web.js';
import {
  findSendableRecipient,
  isChannelMuted,
  isMutableChannel,
  isMutedFor,
  MUTED_FIELDS,
} from '#core/notification/recipient.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { hasCode } from '#root/tests/helper/notification.js';
import { FCM_TEST_ENV } from '#root/tests/helper/push.js';
import { SMS_TEST_ENV } from '#root/tests/helper/sms.js';
import * as userSchema from '#schemas/entity/user.js';
import { mapSeries } from '#utils/async.js';
import { freezeDeep } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const EMAIL_FLAG = 'isEmailMuted';
const SMS_FLAG = 'isSmsMuted';
const TELEGRAM_FLAG = 'isTelegramMuted';
const PUSH_FLAG = 'isPushMuted';

const CONFIG = createTestConfig();
const SMS_CONFIG = createTestConfig({ env: SMS_TEST_ENV });
const FCM_CONFIG = createTestConfig({ env: FCM_TEST_ENV });

const VERIFIED_AT = new Date('2026-11-01T09:00:00.000Z');
const ADDRESS = 'anna@example.com';
const TYPED_ADDRESS = ' Anna@Example.COM ';
const OTHER_ADDRESS = 'bob@example.com';

const PHONE = '+380671234567';
const TYPED_PHONE = '+380 (67) 123-45-67';
const FOREIGN_PHONE = '+447700900123';

// The id of a private chat is the id of its Telegram user, above 32 bits.
const CHAT_ID = 7123456789;
const BLOCKED_AT = new Date('2026-11-20T09:00:00.000Z');

const USER = freezeDeep({
  id: 'f2a0b1c4-0000-7000-8000-000000000001',
  email: ADDRESS,
  emailVerifiedAt: VERIFIED_AT,
  phone: PHONE,
  phoneVerifiedAt: VERIFIED_AT,
  isEmailMuted: false,
  isSmsMuted: false,
  isTelegramMuted: false,
  isPushMuted: false,
});

const ALL_MUTED = freezeDeep({
  ...USER,
  isEmailMuted: true,
  isSmsMuted: true,
  isTelegramMuted: true,
  isPushMuted: true,
});

const UNCONFIRMED = freezeDeep({ ...USER, emailVerifiedAt: null, phoneVerifiedAt: null });

const WELCOME = NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_WELCOME];

const NEVER_SILENCED = Object.freeze([
  NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  NOTIFICATION_TYPE.USER_VERIFY_EMAIL,
  NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
  NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE,
  NOTIFICATION_TYPE.USER_VERIFY_PHONE,
  NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
  NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
  NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE,
  NOTIFICATION_TYPE.USER_API_KEY_CREATED,
]);

const DEVICES = freezeDeep([{ id: '01930000-0000-7000-8000-000000000001', provider: 'fcm' }]);

function runIn(config, fn) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

function mutedOf(flag, value = true) {
  return { ...USER, [flag]: value };
}

describe('the flags of the channels', () => {
  test('name the flag of the user that mutes email, the one that mutes sms, the one that mutes telegram and the one that mutes push, and none that mutes the inbox', () => {
    assert.equal(webChannel.mutedField, undefined);
    assert.equal(emailChannel.mutedField, EMAIL_FLAG);
    assert.equal(smsChannel.mutedField, SMS_FLAG);
    assert.equal(telegramChannel.mutedField, TELEGRAM_FLAG);
    assert.equal(pushChannel.mutedField, PUSH_FLAG);
  });
});

describe('MUTED_FIELDS', () => {
  test('lists the flag each record of a channel names, in the order of the registry, frozen', () => {
    assert.deepEqual(MUTED_FIELDS, [EMAIL_FLAG, SMS_FLAG, TELEGRAM_FLAG, PUSH_FLAG]);
    assert.deepEqual(MUTED_FIELDS, [emailChannel, smsChannel, telegramChannel, pushChannel].map((channel) => channel.mutedField));
    assert.deepEqual(Object.keys(NOTIFICATION_CHANNELS), [webChannel, emailChannel, smsChannel, telegramChannel, pushChannel].map((channel) => channel.name));
    assert.equal(Object.isFrozen(MUTED_FIELDS), true);
  });

  test('holds fields notify() and the drain read the user by, each a boolean property of the user of the API', () => {
    MUTED_FIELDS.forEach((flag) => {
      assert.ok(ACCOUNT_FIELDS.includes(flag), flag);
      assert.equal(userSchema.properties[flag]?.type, 'boolean', flag);
    });
  });
});

describe('isMutableChannel()', () => {
  test('holds for a channel that names a flag of the user, email, sms, telegram and push, and not for the inbox', () => {
    assert.deepEqual([webChannel, emailChannel, smsChannel, telegramChannel, pushChannel].map((channel) => isMutableChannel(channel)), [false, true, true, true, true]);
  });

  test('does not hold for a flag that is no name, or for no channel', () => {
    [{ mutedField: '' }, { mutedField: 42 }, { mutedField: null }, {}, null, undefined].forEach((channel) => {
      assert.equal(isMutableChannel(channel), false, JSON.stringify(channel));
    });
  });
});

describe('isChannelMuted()', () => {
  test('holds for a channel whose flag the user has set, and not while it is clear', () => {
    assert.equal(isChannelMuted(emailChannel, mutedOf(EMAIL_FLAG)), true);
    assert.equal(isChannelMuted(smsChannel, mutedOf(SMS_FLAG)), true);
    assert.equal(isChannelMuted(telegramChannel, mutedOf(TELEGRAM_FLAG)), true);
    assert.equal(isChannelMuted(pushChannel, mutedOf(PUSH_FLAG)), true);
    assert.equal(isChannelMuted(pushChannel, USER), false);
    assert.equal(isChannelMuted(emailChannel, USER), false);
    assert.equal(isChannelMuted(smsChannel, USER), false);
    assert.equal(isChannelMuted(telegramChannel, USER), false);
  });

  test('takes the flag of the channel alone: the flag of another channel mutes nothing of it', () => {
    assert.equal(isChannelMuted(emailChannel, mutedOf(SMS_FLAG)), false);
    assert.equal(isChannelMuted(smsChannel, mutedOf(TELEGRAM_FLAG)), false);
    assert.equal(isChannelMuted(telegramChannel, mutedOf(EMAIL_FLAG)), false);
    assert.equal(isChannelMuted(pushChannel, mutedOf(TELEGRAM_FLAG)), false);
  });

  test('never holds for the inbox, which has no flag, whatever the user has set', () => {
    assert.equal(isChannelMuted(webChannel, ALL_MUTED), false);
  });

  test('takes only true for a set flag, and holds for no user', () => {
    [1, 'true', 'yes', {}, null].forEach((value) => {
      assert.equal(isChannelMuted(emailChannel, mutedOf(EMAIL_FLAG, value)), false, JSON.stringify(value));
    });
    assert.equal(isChannelMuted(emailChannel, null), false);
    assert.equal(isChannelMuted(emailChannel, undefined), false);
  });
});

describe('isMutedFor()', () => {
  test('holds for a type the user may silence on a channel they have muted, and not while it is clear', () => {
    assert.equal(WELCOME.isMutable, true);
    assert.equal(isMutedFor(WELCOME, emailChannel, mutedOf(EMAIL_FLAG)), true);
    assert.equal(isMutedFor(WELCOME, smsChannel, mutedOf(SMS_FLAG)), true);
    assert.equal(isMutedFor(WELCOME, emailChannel, USER), false);
    assert.equal(isMutedFor(WELCOME, emailChannel, mutedOf(SMS_FLAG)), false);
    assert.equal(isMutedFor(WELCOME, webChannel, ALL_MUTED), false);
  });

  test('lets user.welcome alone of the types of the core be silenced: a security notice, a code and a notice of the inbox go to a muted channel all the same', () => {
    const types = Object.keys(NOTIFICATION_TEMPLATES);
    const silenced = types
      .filter((type) => [emailChannel, smsChannel, telegramChannel, pushChannel].some((channel) => isMutedFor(NOTIFICATION_TEMPLATES[type], channel, ALL_MUTED)));

    assert.deepEqual(silenced, types.filter((type) => NOTIFICATION_TEMPLATES[type].isMutable === true));
    assert.equal(silenced.includes(NOTIFICATION_TYPE.USER_WELCOME), true);
    assert.deepEqual(NEVER_SILENCED.filter((type) => silenced.includes(type)), []);
  });

  test('lets no template whose message is a code be silenced', () => {
    const codes = Object.entries(NOTIFICATION_TEMPLATES).filter(([, template]) => hasCode(template.example));

    assert.notDeepEqual(codes, []);
    codes.forEach(([type, template]) => assert.notEqual(template.isMutable, true, type));
  });

  test('takes only isMutable: true of a template, and holds for no template', () => {
    [{}, { isMutable: false }, { isMutable: 'true' }, { isMutable: 1 }, null, undefined].forEach((template) => {
      assert.equal(isMutedFor(template, emailChannel, ALL_MUTED), false, JSON.stringify(template));
    });
  });
});

describe('findSendableRecipient()', () => {
  test('gives the user for the inbox, whatever the config', async () => {
    await mapSeries([CONFIG, SMS_CONFIG], async (config) => {
      assert.equal(await findSendableRecipient(webChannel, USER, { config }), USER);
    });
  });

  test('gives the confirmed address of the user, or the address given in the form addresses are stored, and null without either', async () => {
    assert.equal(await findSendableRecipient(emailChannel, USER, { config: CONFIG }), ADDRESS);
    assert.equal(await findSendableRecipient(emailChannel, USER, { address: OTHER_ADDRESS, config: CONFIG }), OTHER_ADDRESS);
    assert.equal(await findSendableRecipient(emailChannel, UNCONFIRMED, { address: TYPED_ADDRESS, config: CONFIG }), ADDRESS);
    assert.equal(await findSendableRecipient(emailChannel, UNCONFIRMED, { config: CONFIG }), null);
    assert.equal(await findSendableRecipient(emailChannel, USER, { address: 'anna.example.com', config: CONFIG }), null);
  });

  test('gives the confirmed number of the user, or the number given, in E.164, only while a provider that is on reaches it in a country the app texts', async () => {
    assert.equal(await findSendableRecipient(smsChannel, USER, { config: SMS_CONFIG }), PHONE);
    assert.equal(await findSendableRecipient(smsChannel, UNCONFIRMED, { address: TYPED_PHONE, config: SMS_CONFIG }), PHONE);
    assert.equal(await findSendableRecipient(smsChannel, UNCONFIRMED, { config: SMS_CONFIG }), null);
    assert.equal(await findSendableRecipient(smsChannel, USER, { address: FOREIGN_PHONE, config: SMS_CONFIG }), null);
    assert.equal(await findSendableRecipient(smsChannel, USER, { config: CONFIG }), null);
  });

  test('gives the chat of Telegram a deep link linked as the id of the chat, and null while the user has blocked the bot there or has no chat', async () => {
    const linked = { ...USER, telegramChatId: CHAT_ID, telegramUndeliverableAt: null };

    assert.equal(await findSendableRecipient(telegramChannel, linked, { config: CONFIG }), String(CHAT_ID));
    assert.equal(await findSendableRecipient(telegramChannel, { ...linked, telegramUndeliverableAt: BLOCKED_AT }, { config: CONFIG }), null);
    assert.equal(await findSendableRecipient(telegramChannel, USER, { config: CONFIG }), null);
  });

  test('reads the config of the context without one given, and no address of its own without one given', async () => {
    assert.equal(await runIn(SMS_CONFIG, () => findSendableRecipient(smsChannel, USER)), PHONE);
    assert.equal(await runIn(CONFIG, () => findSendableRecipient(smsChannel, USER)), null);
    assert.equal(await runIn(CONFIG, () => findSendableRecipient(emailChannel, USER)), ADDRESS);
  });

  test('gives what findRecipient() of a channel finds for the user and the config, never reading an address for it, and what isSendable() takes of it', async () => {
    const calls = [];
    const channel = {
      async findRecipient(...args) {
        calls.push(args);

        return DEVICES;
      },
      readRecipient() {
        throw new Error('A channel that finds its recipient is never asked to read one');
      },
    };

    assert.equal(await findSendableRecipient(channel, USER, { address: ADDRESS, config: FCM_CONFIG }), DEVICES);
    assert.deepEqual(calls, [[USER, { config: FCM_CONFIG }]]);
    assert.equal(await findSendableRecipient({ ...channel, isSendable: () => false }, USER, { config: FCM_CONFIG }), null);
    assert.equal(await findSendableRecipient({ ...channel, findRecipient: async () => null }, USER, { config: FCM_CONFIG }), null);
  });

  test('gives no device of push for no user, whatever the config, nor while no provider of push is on, without reading the database', async () => {
    await mapSeries([CONFIG, FCM_CONFIG], async (config) => {
      assert.equal(await findSendableRecipient(pushChannel, null, { config }), null);
      assert.equal(await findSendableRecipient(pushChannel, { ...USER, id: null }, { config }), null);
    });
    assert.equal(await findSendableRecipient(pushChannel, USER, { config: CONFIG }), null);
  });
});
