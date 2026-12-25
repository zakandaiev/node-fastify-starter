import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  classifyEmailError,
  createEmailTransportOptions,
  EMAIL_FAILURE_REASON,
  emailChannel,
} from '#core/notification/channels/email.js';
import { CHANNEL_FAILURE, TLS_FAILURE_CODES } from '#core/notification/channels/failure.js';
import {
  findNotificationChannel,
  isSendableRecipient,
  listEnabledChannels,
  listSendingChannels,
  NOTIFICATION_CHANNELS,
} from '#core/notification/channels/index.js';
import { pushChannel } from '#core/notification/channels/push.js';
import { smsChannel } from '#core/notification/channels/sms.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { webChannel } from '#core/notification/channels/web.js';
import { classifyChainError } from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { FCM_TEST_ENV } from '#root/tests/helper/push.js';
import {
  createSmsReceiver,
  KYIVSTAR_TEST_ENV,
  readSmsSection,
  SMS_PATH,
  SMS_TEST_ENV,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { uuidv7 } from '#utils/id.js';
import { compact } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SMTP_HOST = 'smtp.example.com';
const FROM = 'noreply@app.test';
const FROM_DOMAIN = 'app.test';
const SMTP_USER = 'mailer';
const SMTP_PASSWORD = 'mailer-password';
const RECIPIENT = 'anna@example.com';
const OTHER_RECIPIENT = 'bob@example.com';
const EMAIL_ADDRESS_KEY = 'email';
const PADDED_OTHER_RECIPIENT = ' Bob@Example.COM ';
const USER_ID = 'f2a0b1c4-0000-7000-8000-000000000001';
const VERIFIED_AT = new Date('2026-11-01T09:00:00.000Z');
const REFUSED_AT = new Date('2026-11-20T09:00:00.000Z');

const DEFAULT_TIMEOUT_MS = 20000;
const SHORT_TIMEOUT = '3s';
const SHORT_TIMEOUT_MS = 3000;

const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: SMTP_HOST,
  APP_SMTP_PORT: '587',
  APP_SMTP_FROM: FROM,
});

const PHONE = '+380671234567';
const OTHER_PHONE = '+380501234567';
const FOREIGN_PHONE = '+447700900123';
const HOME_CODES = Object.freeze(['380']);
const PHONE_ADDRESS_KEY = 'phone';
const TELEGRAM_ADDRESS_KEY = 'telegramChatId';

const CONFIG = createTestConfig();
const SMTP_CONFIG = createTestConfig({ env: SMTP_ENV });
const SMS_CONFIG = withCallingCodes(SMS_TEST_ENV, HOME_CODES);
const SMTP_SMS_CONFIG = createTestConfig({ env: { ...SMTP_ENV, ...SMS_TEST_ENV } });

function withCallingCodes(env, callingCodes) {
  const base = createTestConfig({ env });

  return createTestConfig({ env, notification: { sms: { ...base.notification.sms, callingCodes } } });
}

const PERMANENT = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: EMAIL_FAILURE_REASON.INVALID_RECIPIENT });
const TEMPORARY = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: null });

const RESPONSE_CODE_REGEXP = /^\d+/;

function refusedBy(reason) {
  return { kind: CHANNEL_FAILURE.REFUSED, reason };
}

function runIn(config, fn) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

function readPhoneRecipient(config, user, address) {
  return runIn(config, () => smsChannel.readRecipient(user, address));
}

function readSmtpOptions(env, sections = {}) {
  const config = createTestConfig({ env: { ...SMTP_ENV, ...env }, ...sections });

  return createEmailTransportOptions(config.notification.email, config);
}

// As nodemailer forms an error of a session.
function createSmtpError({
  code,
  command,
  response = null,
  rejected = null,
  originalCode = null,
}) {
  const error = new Error(response === null ? 'SMTP failure' : `SMTP failure: ${response}`);
  const [responseCode] = RESPONSE_CODE_REGEXP.exec(response ?? '') ?? [];

  return Object.assign(error, compact({
    code,
    command,
    response,
    responseCode: responseCode === undefined
      ? null
      : Number(responseCode),
    rejected,
    originalCode,
  }));
}

function refuseRecipient(response, rejected = [RECIPIENT]) {
  return createSmtpError({
    code: 'EENVELOPE',
    command: 'RCPT TO',
    response,
    rejected,
  });
}

describe('NOTIFICATION_CHANNELS', () => {
  test('has a record of every NOTIFICATION_CHANNEL under its name, and nothing else', () => {
    assert.deepEqual(Object.keys(NOTIFICATION_CHANNELS).sort(), Object.values(NOTIFICATION_CHANNEL).sort());
    Object.entries(NOTIFICATION_CHANNELS).forEach(([name, channel]) => assert.equal(channel.name, name));
  });

  test('gives every channel that is not immediate a send and a classify', () => {
    Object.values(NOTIFICATION_CHANNELS)
      .filter((channel) => !channel.isImmediate)
      .forEach((channel) => {
        assert.equal(typeof channel.send, 'function', channel.name);
        assert.equal(typeof channel.classify, 'function', channel.name);
      });
  });

  test('names the key of notify({ to }) for an address of its own on email, sms and telegram, never on the immediate web or on push, whose devices are no address', () => {
    assert.deepEqual(Object.values(NOTIFICATION_CHANNELS).map((channel) => [channel.name, channel.contact]), [
      [NOTIFICATION_CHANNEL.WEB, undefined],
      [NOTIFICATION_CHANNEL.EMAIL, EMAIL_ADDRESS_KEY],
      [NOTIFICATION_CHANNEL.SMS, PHONE_ADDRESS_KEY],
      [NOTIFICATION_CHANNEL.TELEGRAM, TELEGRAM_ADDRESS_KEY],
      [NOTIFICATION_CHANNEL.PUSH, undefined],
    ]);
    Object.values(NOTIFICATION_CHANNELS)
      .filter((channel) => channel.contact !== undefined)
      .forEach((channel) => assert.equal(channel.isImmediate, false, channel.name));
  });

  test('reads the recipient of a channel with an address of its own off the user, as readRecipient() does, never by findRecipient(): an address given to notify() is read in that form alone; push alone finds its devices', () => {
    const finding = Object.values(NOTIFICATION_CHANNELS).filter((channel) => channel.findRecipient !== undefined);

    assert.deepEqual(finding.map((channel) => channel.name), [NOTIFICATION_CHANNEL.PUSH]);
    Object.values(NOTIFICATION_CHANNELS)
      .filter((channel) => channel.contact !== undefined)
      .forEach((channel) => {
        assert.equal(channel.findRecipient, undefined, channel.name);
        assert.equal(typeof channel.readRecipient, 'function', channel.name);
      });
    Object.values(NOTIFICATION_CHANNELS).forEach((channel) => {
      assert.equal([channel.readRecipient, channel.findRecipient].filter((read) => typeof read === 'function').length, 1, channel.name);
    });
  });

  test('names the refused address in the notice of a mark on email alone, a channel with an address of its own: a chat of Telegram never leaves the server', () => {
    const named = Object.values(NOTIFICATION_CHANNELS).filter((channel) => channel.isAddressNamed !== undefined);

    assert.deepEqual(named.map((channel) => [channel.name, channel.isAddressNamed]), [[NOTIFICATION_CHANNEL.EMAIL, true]]);
    named.forEach((channel) => assert.equal(typeof channel.contact, 'string', channel.name));
  });

  test('gives the marks of a contact refused for good to email and telegram, each with the type of its notice: no template of the core texts the stored phone, a code goes to the number it confirms', () => {
    const marked = Object.values(NOTIFICATION_CHANNELS).filter((channel) => channel.markRefused !== undefined);

    assert.deepEqual(marked.map((channel) => [channel.name, channel.undeliverableType]), [
      [NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE],
      [NOTIFICATION_CHANNEL.TELEGRAM, NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE],
    ]);
    marked.forEach((channel) => assert.equal(typeof channel.markRefused, 'function', channel.name));
  });

  test('clears a mark by a delivery on email alone: a marked address still gets mail, a marked chat gets nothing to deliver', () => {
    const cleared = Object.values(NOTIFICATION_CHANNELS).filter((channel) => channel.markDelivered !== undefined);

    assert.deepEqual(cleared.map((channel) => channel.name), [NOTIFICATION_CHANNEL.EMAIL]);
    assert.equal(typeof emailChannel.markDelivered, 'function');
  });

  test('findNotificationChannel() finds a channel by its name and nothing by any other key', () => {
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.WEB), webChannel);
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.EMAIL), emailChannel);
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.SMS), smsChannel);
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.TELEGRAM), telegramChannel);
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.PUSH), pushChannel);
    ['whatsapp', 'twilio', 'Telegram', 'constructor', '__proto__', 'toString', '', null, undefined, 42].forEach((name) => {
      assert.equal(findNotificationChannel(name), null, String(name));
    });
  });
});

describe('listEnabledChannels() and listSendingChannels()', () => {
  test('know web only, which nothing sends, without the settings of SMTP, of any SMS provider and of the bot', () => {
    assert.deepEqual(listEnabledChannels(CONFIG), [NOTIFICATION_CHANNEL.WEB]);
    assert.deepEqual(listSendingChannels(CONFIG), []);
  });

  test('add telegram, which a worker sends, with the settings of the bot', () => {
    const botConfig = createTestConfig({ env: TELEGRAM_BOT_ENV });
    const allConfig = createTestConfig({
      env: {
        ...SMTP_ENV,
        ...SMS_TEST_ENV,
        ...TELEGRAM_BOT_ENV,
        ...FCM_TEST_ENV,
      },
    });

    assert.deepEqual(listEnabledChannels(botConfig), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.TELEGRAM]);
    assert.deepEqual(listSendingChannels(botConfig), [NOTIFICATION_CHANNEL.TELEGRAM]);
    assert.deepEqual(listEnabledChannels(allConfig), Object.values(NOTIFICATION_CHANNEL));
    assert.deepEqual(listSendingChannels(allConfig), [NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.SMS, NOTIFICATION_CHANNEL.TELEGRAM, NOTIFICATION_CHANNEL.PUSH]);
  });

  test('add push, which a worker sends, with the settings of FCM', () => {
    const fcmConfig = createTestConfig({ env: FCM_TEST_ENV });

    assert.deepEqual(listEnabledChannels(fcmConfig), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.PUSH]);
    assert.deepEqual(listSendingChannels(fcmConfig), [NOTIFICATION_CHANNEL.PUSH]);
  });

  test('add email, which a worker sends, with them', () => {
    assert.deepEqual(listEnabledChannels(SMTP_CONFIG), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL]);
    assert.deepEqual(listSendingChannels(SMTP_CONFIG), [NOTIFICATION_CHANNEL.EMAIL]);
  });

  test('add sms, which a worker sends, with the settings of any SMS provider', () => {
    [TWILIO_TEST_ENV, KYIVSTAR_TEST_ENV, SMS_TEST_ENV].forEach((env) => {
      const config = createTestConfig({ env });

      assert.deepEqual(listEnabledChannels(config), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.SMS], Object.keys(env).join());
      assert.deepEqual(listSendingChannels(config), [NOTIFICATION_CHANNEL.SMS], Object.keys(env).join());
    });
    assert.deepEqual(listEnabledChannels(SMTP_SMS_CONFIG), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.SMS]);
    assert.deepEqual(listSendingChannels(SMTP_SMS_CONFIG), [NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.SMS]);
  });
});

describe('isSendableRecipient()', () => {
  test('takes every recipient a channel without isSendable() reads, whatever its config: web and email', () => {
    const user = { id: USER_ID, email: RECIPIENT, emailVerifiedAt: VERIFIED_AT };

    assert.deepEqual([webChannel.isSendable, emailChannel.isSendable], [undefined, undefined]);
    [CONFIG, SMTP_CONFIG, SMS_CONFIG].forEach((config, index) => {
      assert.equal(isSendableRecipient(webChannel, user, config), true, String(index));
      assert.equal(isSendableRecipient(emailChannel, RECIPIENT, config), true, String(index));
    });
  });

  test('asks isSendable() of the sms channel: a number of a country config.notification.sms.callingCodes names that a provider which is on reaches', () => {
    assert.equal(isSendableRecipient(smsChannel, PHONE, SMS_CONFIG), true);
    assert.equal(isSendableRecipient(smsChannel, FOREIGN_PHONE, SMS_CONFIG), false);
    assert.equal(isSendableRecipient(smsChannel, PHONE, CONFIG), false);
    assert.equal(isSendableRecipient(smsChannel, PHONE, SMTP_CONFIG), false);
  });
});

describe('webChannel', () => {
  test('is immediate and always on', () => {
    assert.equal(webChannel.isImmediate, true);
    assert.equal(webChannel.isEnabled(CONFIG), true);
    assert.equal(webChannel.isEnabled(SMTP_CONFIG), true);
  });

  test('has the user for its recipient, and nobody without one', () => {
    const user = { id: 'f2a0b1c4-0000-7000-8000-000000000001', email: null, emailVerifiedAt: null };

    assert.equal(webChannel.readRecipient(user), user);
    assert.equal(webChannel.readRecipient(null), null);
    assert.equal(webChannel.readRecipient(undefined), null);
  });
});

describe('emailChannel', () => {
  test('is on with the settings of SMTP only', () => {
    assert.equal(emailChannel.isImmediate, false);
    assert.equal(emailChannel.isEnabled(CONFIG), false);
    assert.equal(emailChannel.isEnabled(SMTP_CONFIG), true);
  });

  test('has the confirmed address of the user for its recipient, in the form addresses are stored', () => {
    const verifiedAt = new Date('2026-11-01T09:00:00.000Z');

    assert.equal(emailChannel.readRecipient({ email: RECIPIENT, emailVerifiedAt: verifiedAt }), RECIPIENT);
    assert.equal(emailChannel.readRecipient({ email: ' Anna@Example.com ', emailVerifiedAt: verifiedAt }), RECIPIENT);
  });

  test('has no recipient without a confirmed and valid address', () => {
    const verifiedAt = new Date('2026-11-01T09:00:00.000Z');
    const users = [
      { email: RECIPIENT, emailVerifiedAt: null },
      { email: RECIPIENT },
      { email: null, emailVerifiedAt: verifiedAt },
      { email: 'not an address', emailVerifiedAt: verifiedAt },
      null,
      undefined,
    ];

    users.forEach((user) => assert.equal(emailChannel.readRecipient(user), null, JSON.stringify(user)));
  });

  test('takes an address of its own, such as one a code confirms, over the confirmed one, in the form addresses are stored', () => {
    const users = [
      { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT },
      { email: RECIPIENT, emailVerifiedAt: null },
      { email: null, emailVerifiedAt: null },
      null,
    ];

    users.forEach((user) => {
      assert.equal(emailChannel.readRecipient(user, OTHER_RECIPIENT), OTHER_RECIPIENT, JSON.stringify(user));
      assert.equal(emailChannel.readRecipient(user, PADDED_OTHER_RECIPIENT), OTHER_RECIPIENT, JSON.stringify(user));
    });
  });

  test('has no recipient for an address of its own that is no address, and never falls back to the confirmed one', () => {
    const user = { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT };

    ['not an address', '', '   ', 42, {}, [OTHER_RECIPIENT]].forEach((address) => {
      assert.equal(emailChannel.readRecipient(user, address), null, JSON.stringify(address));
    });
  });

  test('takes null and an address left out for no address of its own: the confirmed address alone', () => {
    const confirmed = { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT };
    const unconfirmed = { email: RECIPIENT, emailVerifiedAt: null };

    assert.equal(emailChannel.readRecipient(confirmed, null), RECIPIENT);
    assert.equal(emailChannel.readRecipient(confirmed, undefined), RECIPIENT);
    assert.equal(emailChannel.readRecipient(unconfirmed, null), null);
    assert.equal(emailChannel.readRecipient(null, null), null);
  });

  test('still has a confirmed address the mail server refused for good for its recipient: the mark tells the user, it stops no mail', () => {
    const user = {
      email: RECIPIENT,
      emailVerifiedAt: VERIFIED_AT,
      emailUndeliverableAt: REFUSED_AT,
    };

    assert.equal(emailChannel.readRecipient(user), RECIPIENT);
    assert.equal(emailChannel.readRecipient(user, null), RECIPIENT);
  });

  test('markDelivered() writes nothing for a user without the mark, without asking the database', async () => {
    const users = [
      { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT, emailUndeliverableAt: null },
      { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT },
      null,
      undefined,
    ];
    const results = await Promise.all(users.map((user) => emailChannel.markDelivered({ userId: USER_ID, user, recipient: RECIPIENT })));

    assert.deepEqual(results, users.map(() => false));
  });

  test('send() refuses with a TypeError while the channel is off', async () => {
    const context = createContext({ config: CONFIG, log: createLogger(CONFIG.logger) });
    const message = { subject: 'Subject', text: 'Text', html: '<p>Text</p>' };
    const error = await rejectionOf(runInContext(context, () => emailChannel.send(message, RECIPIENT)));

    assert.equal(error instanceof TypeError, true);
    assert.match(error.message, /config\.notification\.email/);
  });

  test('classifies with classifyEmailError()', () => {
    assert.equal(emailChannel.classify, classifyEmailError);
  });
});

describe('smsChannel', () => {
  const VERIFIED = Object.freeze({ phone: PHONE, phoneVerifiedAt: VERIFIED_AT });
  const FOREIGN_CODES = Object.freeze(['380', '44']);

  test('is on with the settings of any SMS provider its failover names, and is not immediate', () => {
    const unlisted = createTestConfig({ env: SMS_TEST_ENV, notification: { sms: { ...SMS_CONFIG.notification.sms, failover: [] } } });

    assert.equal(smsChannel.isImmediate, false);
    assert.equal(smsChannel.isEnabled(CONFIG), false);
    assert.equal(smsChannel.isEnabled(SMTP_CONFIG), false);
    assert.equal(smsChannel.isEnabled(createTestConfig({ env: TWILIO_TEST_ENV })), true);
    assert.equal(smsChannel.isEnabled(createTestConfig({ env: KYIVSTAR_TEST_ENV })), true);
    assert.equal(smsChannel.isEnabled(SMS_CONFIG), true);
    assert.equal(smsChannel.isEnabled(unlisted), false);
  });

  test('names "phone" the key of notify({ to }) for a number of its own, and keeps no mark of a number refused for good', () => {
    assert.equal(smsChannel.contact, PHONE_ADDRESS_KEY);
    assert.equal(smsChannel.markRefused, undefined);
    assert.equal(smsChannel.markDelivered, undefined);
    assert.equal(smsChannel.undeliverableType, undefined);
  });

  test('has the confirmed number of the user for its recipient, in E.164, the form numbers are stored and providers take', () => {
    assert.equal(readPhoneRecipient(SMS_CONFIG, VERIFIED), PHONE);
    assert.equal(readPhoneRecipient(SMS_CONFIG, { ...VERIFIED, phone: '+380 (67) 123-45-67' }), PHONE);
  });

  test('has no recipient without a confirmed and valid international number', () => {
    const users = [
      { phone: PHONE, phoneVerifiedAt: null },
      { phone: PHONE },
      { phone: null, phoneVerifiedAt: VERIFIED_AT },
      { phone: '0671234567', phoneVerifiedAt: VERIFIED_AT },
      { phone: 'not a number', phoneVerifiedAt: VERIFIED_AT },
      { email: RECIPIENT, emailVerifiedAt: VERIFIED_AT },
      null,
      undefined,
    ];

    users.forEach((user) => assert.equal(readPhoneRecipient(SMS_CONFIG, user), null, JSON.stringify(user)));
  });

  test('takes a number of its own, such as one a code confirms, over the confirmed one, normalized to E.164', () => {
    [VERIFIED, { phone: PHONE, phoneVerifiedAt: null }, { phone: null, phoneVerifiedAt: null }, null].forEach((user) => {
      assert.equal(readPhoneRecipient(SMS_CONFIG, user, OTHER_PHONE), OTHER_PHONE, JSON.stringify(user));
      assert.equal(readPhoneRecipient(SMS_CONFIG, user, ' +380 (50) 123-45-67 '), OTHER_PHONE, JSON.stringify(user));
    });
  });

  test('has no recipient for a number of its own that is no international number, and never falls back to the confirmed one', () => {
    ['0501234567', '380501234567', '+0501234567', '+380', 'not a number', '', '   ', 42, {}, [OTHER_PHONE]].forEach((address) => {
      assert.equal(readPhoneRecipient(SMS_CONFIG, VERIFIED, address), null, JSON.stringify(address));
    });
  });

  test('takes null and an address left out for no number of its own: the confirmed number alone', () => {
    assert.equal(readPhoneRecipient(SMS_CONFIG, VERIFIED, null), PHONE);
    assert.equal(readPhoneRecipient(SMS_CONFIG, VERIFIED, undefined), PHONE);
    assert.equal(readPhoneRecipient(SMS_CONFIG, { phone: PHONE, phoneVerifiedAt: null }, null), null);
  });

  test('reads a number whatever the countries and the providers: whether the app texts it is isSendable()', () => {
    assert.equal(readPhoneRecipient(SMS_CONFIG, null, FOREIGN_PHONE), FOREIGN_PHONE);
    assert.equal(readPhoneRecipient(SMS_CONFIG, { phone: FOREIGN_PHONE, phoneVerifiedAt: VERIFIED_AT }), FOREIGN_PHONE);
    assert.equal(readPhoneRecipient(CONFIG, VERIFIED), PHONE);
  });

  test('sends to no number outside config.notification.sms.callingCodes, a confirmed number included: a list changed since the number was confirmed holds for it too', () => {
    assert.equal(smsChannel.isSendable(PHONE, SMS_CONFIG), true);
    assert.equal(smsChannel.isSendable(FOREIGN_PHONE, SMS_CONFIG), false);
    assert.equal(smsChannel.isSendable(FOREIGN_PHONE, withCallingCodes(SMS_TEST_ENV, FOREIGN_CODES)), true);
  });

  test('sends to no number that no provider which is on reaches: the gateway of Ukraine alone takes no number of another country', () => {
    const kyivstarOnly = withCallingCodes(KYIVSTAR_TEST_ENV, FOREIGN_CODES);
    const twilioOnly = withCallingCodes(TWILIO_TEST_ENV, FOREIGN_CODES);

    assert.equal(smsChannel.isSendable(FOREIGN_PHONE, kyivstarOnly), false);
    assert.equal(smsChannel.isSendable(PHONE, kyivstarOnly), true);
    assert.equal(smsChannel.isSendable(FOREIGN_PHONE, twilioOnly), true);
  });

  test('sends to no number while no provider is on, and reads the config of the context without one given', () => {
    assert.equal(smsChannel.isSendable(PHONE, CONFIG), false);
    assert.equal(runIn(SMS_CONFIG, () => smsChannel.isSendable(PHONE)), true);
    assert.equal(runIn(CONFIG, () => smsChannel.isSendable(PHONE)), false);
  });

  test('send() sends through the providers of its failover and resolves with the one that sent and its id of the message', async (t) => {
    const receiver = await createSmsReceiver(t);
    const config = createTestConfig({ notification: { sms: readSmsSection(receiver) } });
    const row = {
      id: uuidv7(),
      type: NOTIFICATION_TYPE.USER_VERIFY_PHONE,
      channel: NOTIFICATION_CHANNEL.SMS,
      attempts: 1,
      payload: {},
    };
    const sent = await runIn(config, () => smsChannel.send({ text: 'Text' }, PHONE, { row }));

    assert.deepEqual(sent, { provider: NOTIFICATION_PROVIDER.KYIVSTAR, providerMessageId: '20200000-0000-0000-0000-000000000001' });
    assert.equal(receiver.findRequests(SMS_PATH.KYIVSTAR_SMS).length, 1);
    assert.equal(receiver.findRequests(SMS_PATH.TWILIO_MESSAGES).length, 0);
  });

  test('classifies with classifyChainError()', () => {
    assert.equal(smsChannel.classify, classifyChainError);
  });
});

describe('createEmailTransportOptions()', () => {
  test('requires STARTTLS on a port other than 465, names the domain of the From address in EHLO and waits channelTimeout at every step', () => {
    assert.deepEqual(readSmtpOptions({}), {
      host: SMTP_HOST,
      port: 587,
      secure: false,
      requireTLS: true,
      name: FROM_DOMAIN,
      connectionTimeout: DEFAULT_TIMEOUT_MS,
      greetingTimeout: DEFAULT_TIMEOUT_MS,
      socketTimeout: DEFAULT_TIMEOUT_MS,
      dnsTimeout: DEFAULT_TIMEOUT_MS,
      tls: { minVersion: 'TLSv1.2' },
    });
  });

  test('speaks TLS from the first byte on port 465, where STARTTLS has no place', () => {
    const options = readSmtpOptions({ APP_SMTP_PORT: '465' });

    assert.equal(options.secure, true);
    assert.equal(options.requireTLS, false);
  });

  test('requires STARTTLS on every other port', () => {
    ['25', '2525', '587'].forEach((port) => {
      const options = readSmtpOptions({ APP_SMTP_PORT: port });

      assert.deepEqual({ secure: options.secure, requireTLS: options.requireTLS }, { secure: false, requireTLS: true }, port);
    });
  });

  test('takes every timeout from config.notification.channelTimeout', () => {
    const options = readSmtpOptions({}, { notification: { channelTimeout: SHORT_TIMEOUT } });

    assert.deepEqual(
      [options.connectionTimeout, options.greetingTimeout, options.socketTimeout, options.dnsTimeout],
      [SHORT_TIMEOUT_MS, SHORT_TIMEOUT_MS, SHORT_TIMEOUT_MS, SHORT_TIMEOUT_MS],
    );
  });

  test('logs in only with a user: without one the relay takes the app by its address', () => {
    assert.equal(Object.hasOwn(readSmtpOptions({}), 'auth'), false);
    assert.deepEqual(readSmtpOptions({ APP_SMTP_USER: SMTP_USER, APP_SMTP_PASSWORD: SMTP_PASSWORD }).auth, { user: SMTP_USER, pass: SMTP_PASSWORD });
  });

  test('names the domain of the From address in EHLO as the stored address writes it, in ASCII', () => {
    assert.equal(readSmtpOptions({ APP_SMTP_FROM: 'NoReply@Mail.App.Test' }).name, 'mail.app.test');
    assert.equal(readSmtpOptions({ APP_SMTP_FROM: 'noreply@пошта.укр' }).name, 'xn--80a1acn3a.xn--j1amh');
  });

  test('names the domain of the From address in EHLO as it is written when the domain has no ASCII form', () => {
    // A label that mixes a left-to-right and a right-to-left letter breaks the bidi rule of IDNA.
    const domain = `relay${String.fromCharCode(0x05D0)}.test`;

    assert.equal(readSmtpOptions({ APP_SMTP_FROM: `noreply@${domain}` }).name, domain);
  });

  test('refuses settings that are no settings of SMTP', () => {
    const settings = SMTP_CONFIG.notification.email;
    const broken = [
      null,
      undefined,
      { ...settings, host: '' },
      { ...settings, port: '587' },
      { ...settings, from: 'noreply' },
      { ...settings, from: null },
    ];

    broken.forEach((value) => assert.throws(() => createEmailTransportOptions(value, SMTP_CONFIG), TypeError, JSON.stringify(value)));
  });
});

describe('classifyEmailError(): permanent, a refusal of the recipient itself', () => {
  const RECIPIENT_REFUSALS = [
    `550 5.1.1 <${RECIPIENT}>: Recipient address rejected: User unknown in virtual mailbox table`,
    '550 5.2.1 The email account that you tried to reach is disabled',
    '550-5.1.1 The email account that you tried to reach does not exist.\n550 5.1.1 https://support.google.com/mail/?p=NoSuchUser',
    '550  5.1.1 Mailbox unavailable',
    '553 sorry, that domain is not in my list of allowed rcpthosts',
    '550 5.1.1 <ANNA@EXAMPLE.COM>: Recipient address rejected: User unknown in local recipient table',
    '550 5.1.0 <anna@example.com>: Recipient address rejected: User unknown',
  ];

  RECIPIENT_REFUSALS.forEach((response) => {
    test(`"${response.split('\n')[0]}" on RCPT`, () => {
      assert.deepEqual(classifyEmailError(refuseRecipient(response)), PERMANENT);
    });
  });

  test('a recipient nodemailer refused itself', () => {
    assert.deepEqual(classifyEmailError(createSmtpError({ code: 'EENVELOPE', command: 'API', rejected: [RECIPIENT] })), PERMANENT);
  });
});

describe('classifyEmailError(): refused, a refusal of the app', () => {
  const APP_REFUSALS = [
    {
      what: 'a refused login',
      error: createSmtpError({ code: 'EAUTH', command: 'AUTH PLAIN', response: '535 5.7.8 Username and Password not accepted' }),
      reason: EMAIL_FAILURE_REASON.AUTH,
    },
    {
      what: 'credentials nodemailer has not got',
      error: createSmtpError({ code: 'EAUTH', command: 'API' }),
      reason: EMAIL_FAILURE_REASON.AUTH,
    },
    {
      what: 'a login refused with a 421',
      error: createSmtpError({ code: 'EAUTH', command: 'AUTH PLAIN', response: '421 4.7.0 Temporary System Problem' }),
      reason: EMAIL_FAILURE_REASON.AUTH,
    },
    {
      what: 'a STARTTLS the server does not know',
      error: createSmtpError({ code: 'ETLS', command: 'STARTTLS', response: '502 5.5.1 Unrecognized command' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a TLS upgrade that failed',
      error: createSmtpError({ code: 'ETLS', command: 'STARTTLS' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a self-signed certificate the client does not trust',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a chain that ends in an authority the client does not trust',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'SELF_SIGNED_CERT_IN_CHAIN' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a chain without its intermediate certificate',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'an issuer the client does not know',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'an expired certificate',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'CERT_HAS_EXPIRED' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a certificate not valid yet',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'CERT_NOT_YET_VALID' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a certificate of another host',
      error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a certificate refused during STARTTLS',
      error: createSmtpError({ code: 'ETLS', command: 'STARTTLS', originalCode: 'CERT_HAS_EXPIRED' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a certificate failure nodemailer has not wrapped',
      error: createSmtpError({ code: 'CERT_REVOKED', command: 'CONN' }),
      reason: EMAIL_FAILURE_REASON.TLS,
    },
    {
      what: 'a 421 in the greeting',
      error: createSmtpError({ code: 'EPROTOCOL', command: 'CONN', response: '421 4.3.2 Service not available' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 421 on EHLO',
      error: createSmtpError({ code: 'ECONNECTION', command: 'EHLO', response: '421 4.7.0 Try again later, closing connection. (EHLO)' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 421 on MAIL FROM',
      error: createSmtpError({ code: 'EENVELOPE', command: 'MAIL FROM', response: '421 4.7.0 Too many connections' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 421 after the data',
      error: createSmtpError({ code: 'EMESSAGE', command: 'DATA', response: '421 4.4.2 Connection dropped' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 5xx greeting',
      error: createSmtpError({ code: 'EPROTOCOL', command: 'CONN', response: '554 5.7.1 Client host blocked' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 5xx on EHLO',
      error: createSmtpError({ code: 'ECONNECTION', command: 'EHLO', response: '550 5.7.1 EHLO name refused' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 5xx on HELO',
      error: createSmtpError({ code: 'EPROTOCOL', command: 'HELO', response: '501 5.5.4 Invalid domain name' }),
      reason: EMAIL_FAILURE_REASON.CLIENT,
    },
    {
      what: 'a 5xx on MAIL FROM',
      error: createSmtpError({ code: 'EENVELOPE', command: 'MAIL FROM', response: '550 5.7.0 Mail relay denied' }),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a sender nodemailer refused itself',
      error: createSmtpError({ code: 'EENVELOPE', command: 'API' }),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a sender address refused on RCPT (X.1.7)',
      error: refuseRecipient('550 5.1.7 <noreply@app.test>: Sender address rejected: invalid address'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a sender domain refused on RCPT (X.1.8)',
      error: refuseRecipient('553 5.1.8 <noreply@app.test>: Sender address rejected: Domain not found'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a sender address refused on RCPT with a status of the recipient (5.1.0), as Postfix answers an unlisted sender',
      error: refuseRecipient('550 5.1.0 <noreply@app.test>: Sender address rejected: User unknown in virtual mailbox table'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a mailbox status on RCPT that names an address the server has not refused as a recipient (5.2.1)',
      error: refuseRecipient('550 5.2.1 <noreply@app.test>: Mailbox disabled for sending'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a status of the recipient on RCPT that names the refused recipient beside another address',
      error: refuseRecipient('550 5.1.1 <anna@example.com>: Recipient address rejected; from=<noreply@app.test>'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a status of the recipient on RCPT that names an address while the error lists no refused recipients',
      error: refuseRecipient('550 5.1.1 <anna@example.com>: Recipient address rejected: User unknown', null),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a policy of the relay on RCPT (5.7.x)',
      error: refuseRecipient('550 5.7.1 Relaying denied'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
    {
      what: 'a sending limit on RCPT (5.4.5)',
      error: refuseRecipient('550 5.4.5 Daily user sending quota exceeded'),
      reason: EMAIL_FAILURE_REASON.SENDER,
    },
  ];

  APP_REFUSALS.forEach(({ what, error, reason }) => {
    test(`"${reason}" for ${what}`, () => {
      assert.deepEqual(classifyEmailError(error), refusedBy(reason));
    });
  });
});

describe('TLS_FAILURE_CODES', () => {
  test('lists the codes node:tls gives a certificate it does not trust or that is not of the host, and TLS spoken to a plain port, frozen, each once', () => {
    assert.equal(Object.isFrozen(TLS_FAILURE_CODES), true);
    assert.equal(new Set(TLS_FAILURE_CODES).size, TLS_FAILURE_CODES.length);
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER'].forEach((code) => {
      assert.equal(TLS_FAILURE_CODES.includes(code), true, code);
    });
  });

  test('is what classifyEmailError() reads as a refusal of the TLS of the app: each code as the originalCode of a socket error, and as the code itself, implicit TLS to a plain SMTP port among them', () => {
    TLS_FAILURE_CODES.forEach((code) => {
      assert.deepEqual(classifyEmailError(createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: code })), refusedBy(EMAIL_FAILURE_REASON.TLS), code);
      assert.deepEqual(classifyEmailError(createSmtpError({ code, command: 'CONN' })), refusedBy(EMAIL_FAILURE_REASON.TLS), code);
    });
  });
});

describe('classifyEmailError(): temporary, everything else', () => {
  const TEMPORARY_FAILURES = [
    { what: 'a connection that failed', error: createSmtpError({ code: 'ECONNECTION', command: 'CONN' }) },
    { what: 'a broken socket', error: createSmtpError({ code: 'ESOCKET', command: 'CONN' }) },
    { what: 'a socket the server reset', error: createSmtpError({ code: 'ESOCKET', command: 'CONN', originalCode: 'ECONNRESET' }) },
    { what: 'a connection the server refused', error: createSmtpError({ code: 'ECONNECTION', command: 'CONN', originalCode: 'ECONNREFUSED' }) },
    { what: 'a timeout', error: createSmtpError({ code: 'ETIMEDOUT', command: 'CONN' }) },
    { what: 'a lookup that failed', error: createSmtpError({ code: 'EDNS', command: 'CONN' }) },
    { what: 'a greylisting 450 on RCPT', error: refuseRecipient('450 4.2.0 <anna@example.com>: Recipient address rejected: Greylisted') },
    { what: 'a 451 on RCPT', error: refuseRecipient('451 4.3.0 Temporary lookup failure') },
    { what: 'a 452 on MAIL FROM', error: createSmtpError({ code: 'EENVELOPE', command: 'MAIL FROM', response: '452 4.3.1 Insufficient system storage' }) },
    { what: 'a 5xx on DATA', error: createSmtpError({ code: 'EENVELOPE', command: 'DATA', response: '554 5.5.1 Error: no valid recipients' }) },
    { what: 'a 5xx after the data', error: createSmtpError({ code: 'EMESSAGE', command: 'DATA', response: '550 5.7.1 Message rejected as spam' }) },
    { what: 'a refusal of the recipient that names no refused recipient', error: refuseRecipient('550 5.1.1 User unknown', []) },
    { what: 'a 450 on RCPT that names the sender', error: refuseRecipient('450 4.1.8 <noreply@app.test>: Sender address rejected: Domain not found') },
    { what: 'an error of no session', error: new Error('Unexpected') },
    { what: 'null', error: null },
    { what: 'undefined', error: undefined },
  ];

  TEMPORARY_FAILURES.forEach(({ what, error }) => {
    test(`for ${what}`, () => {
      assert.deepEqual(classifyEmailError(error), TEMPORARY);
    });
  });
});
