import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  classifyEmailError,
  createEmailTransportOptions,
  EMAIL_FAILURE_REASON,
  emailChannel,
} from '#core/notification/channels/email.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  findNotificationChannel,
  listEnabledChannels,
  listSendingChannels,
  NOTIFICATION_CHANNELS,
} from '#core/notification/channels/index.js';
import { webChannel } from '#core/notification/channels/web.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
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

const CONFIG = createTestConfig();
const SMTP_CONFIG = createTestConfig({ env: SMTP_ENV });

const PERMANENT = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: EMAIL_FAILURE_REASON.INVALID_RECIPIENT });
const TEMPORARY = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: null });

const RESPONSE_CODE_REGEXP = /^\d+/;

function refusedBy(reason) {
  return { kind: CHANNEL_FAILURE.REFUSED, reason };
}

function readSmtpOptions(env, sections = {}) {
  const config = createTestConfig({ env: { ...SMTP_ENV, ...env }, ...sections });

  return createEmailTransportOptions(config.notification.email, config);
}

// As nodemailer forms an error of a session: the code of the step, the command, the reply and its code, the recipients
// the server refused when the envelope failed on them, and the code of node:tls or node:net it replaced.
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

  test('names the key of notify({ to }) for an address of its own on email alone, and gives a channel with one the marks of a contact refused for good', () => {
    assert.deepEqual(Object.values(NOTIFICATION_CHANNELS).map((channel) => [channel.name, channel.contact]), [
      [NOTIFICATION_CHANNEL.WEB, undefined],
      [NOTIFICATION_CHANNEL.EMAIL, EMAIL_ADDRESS_KEY],
    ]);
    Object.values(NOTIFICATION_CHANNELS)
      .filter((channel) => channel.contact !== undefined)
      .forEach((channel) => {
        assert.equal(channel.isImmediate, false, channel.name);
        assert.equal(typeof channel.markRefused, 'function', channel.name);
        assert.equal(typeof channel.markDelivered, 'function', channel.name);
      });
  });

  test('findNotificationChannel() finds a channel by its name and nothing by any other key', () => {
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.WEB), webChannel);
    assert.equal(findNotificationChannel(NOTIFICATION_CHANNEL.EMAIL), emailChannel);
    ['sms', 'constructor', '__proto__', 'toString', '', null, undefined, 42].forEach((name) => {
      assert.equal(findNotificationChannel(name), null, String(name));
    });
  });
});

describe('listEnabledChannels() and listSendingChannels()', () => {
  test('know web only, which nothing sends, without the settings of SMTP', () => {
    assert.deepEqual(listEnabledChannels(CONFIG), [NOTIFICATION_CHANNEL.WEB]);
    assert.deepEqual(listSendingChannels(CONFIG), []);
  });

  test('add email, which a worker sends, with them', () => {
    assert.deepEqual(listEnabledChannels(SMTP_CONFIG), [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL]);
    assert.deepEqual(listSendingChannels(SMTP_CONFIG), [NOTIFICATION_CHANNEL.EMAIL]);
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
    { what: 'a recipient nodemailer refused itself', error: createSmtpError({ code: 'EENVELOPE', command: 'API' }) },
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
