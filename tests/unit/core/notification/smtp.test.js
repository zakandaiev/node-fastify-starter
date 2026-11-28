import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { classifyEmailError, createEmailTransportOptions, emailChannel } from '#core/notification/channels/email.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { renderNotification } from '#core/notification/render.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createSmtpServer, readMessageHeader, SMTP_STEP } from '#root/tests/helper/smtp.js';
import { createCertificate, trustCertificate } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import { compact } from '#utils/object.js';
import { escapeRegExp } from '#utils/string.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createTransport } from 'nodemailer';

const LOOPBACK = '127.0.0.1';
const FOREIGN_HOST = 'localhost';
const FROM = 'noreply@app.test';
const FROM_DOMAIN = 'app.test';
const RECIPIENT = 'anna@example.com';
// The address a list parser finds at the end of a stored one that holds a separator.
const SPLIT_RECIPIENT = 'bob@example.com';
const SMTP_USER = 'mailer';
const SMTP_PASSWORD = 'mailer-password';
const IMPLICIT_TLS_PORT = 465;

// Far below the 20s of the app: a send that hangs fails its test in seconds.
const SEND_TIMEOUT = '5s';

const MESSAGE = Object.freeze({
  subject: 'Welcome',
  text: 'Your account is ready.',
  html: '<p>Your account is ready.</p>',
});

const CERTIFICATE = createCertificate(LOOPBACK);

function openChannel(server, { user = null } = {}) {
  const config = createTestConfig({
    env: compact({
      APP_SMTP_HOST: server.host,
      APP_SMTP_PORT: String(server.port),
      APP_SMTP_FROM: FROM,
      APP_SMTP_USER: user,
      APP_SMTP_PASSWORD: user === null
        ? null
        : SMTP_PASSWORD,
    }),
    notification: { channelTimeout: SEND_TIMEOUT },
  });
  const context = createContext({ config, log: createLogger(config.logger) });

  function run(fn) {
    return runInContext(context, fn);
  }

  function send(message = MESSAGE, recipient = RECIPIENT) {
    return run(() => emailChannel.send(message, recipient));
  }

  return { config, run, send };
}

async function openTlsServer(t, options = {}) {
  trustCertificate(t, CERTIFICATE.cert);

  return createSmtpServer(t, { certificate: CERTIFICATE, ...options });
}

function listVerbs(server) {
  return server.commands.map(({ verb }) => verb);
}

function listArguments(server, step) {
  return server.commands.filter(({ verb }) => verb === step).map(({ argument }) => argument);
}

describe('emailChannel.send: TLS', () => {
  test('goes over STARTTLS on a port other than 465, with the EHLO name of the domain of the From address', async (t) => {
    const server = await openTlsServer(t);
    const { send } = openChannel(server);
    const result = await send();
    const [plainEhlo] = server.commands;
    const afterTls = server.commands.slice(listVerbs(server).indexOf(SMTP_STEP.STARTTLS) + 1);

    assert.equal(typeof result.messageId, 'string');
    assert.deepEqual(plainEhlo, { verb: SMTP_STEP.EHLO, argument: FROM_DOMAIN, isSecure: false });
    assert.deepEqual(listVerbs(server).slice(0, 3), [SMTP_STEP.EHLO, SMTP_STEP.STARTTLS, SMTP_STEP.EHLO]);
    assert.equal(afterTls.length > 0 && afterTls.every(({ isSecure }) => isSecure), true);
    assert.deepEqual(server.messages.map(({ from, to }) => ({ from, to })), [{ from: FROM, to: [RECIPIENT] }]);
  });

  test('speaks TLS from the first byte with the options of port 465', async (t) => {
    const server = await openTlsServer(t, { isImplicitTls: true });
    const { config } = openChannel(server);
    const options = createEmailTransportOptions({ ...config.notification.email, port: IMPLICIT_TLS_PORT }, config);

    assert.equal(options.secure, true);
    assert.equal(options.requireTLS, false);

    await createTransport({ ...options, port: server.port }).sendMail({ from: FROM, to: RECIPIENT, ...MESSAGE });

    assert.equal(listVerbs(server).includes(SMTP_STEP.STARTTLS), false);
    assert.equal(server.commands.every(({ isSecure }) => isSecure), true);
    assert.equal(server.messages.length, 1);
  });

  test('refuses a server that offers no STARTTLS with "tls": nothing goes in plain text', async (t) => {
    const server = await createSmtpServer(t);
    const { send } = openChannel(server);
    const error = await rejectionOf(send());

    assert.deepEqual(classifyEmailError(error), { kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' });
    assert.deepEqual(listVerbs(server), [SMTP_STEP.EHLO, SMTP_STEP.STARTTLS]);
    assert.deepEqual(server.messages, []);
  });

  test('refuses a certificate it does not trust before the envelope with "tls": the setup of the app needs a person', async (t) => {
    const server = await createSmtpServer(t, { certificate: CERTIFICATE });
    const { send } = openChannel(server);
    const error = await rejectionOf(send());

    assert.deepEqual([error.code, error.originalCode], ['ESOCKET', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
    assert.deepEqual(classifyEmailError(error), { kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' });
    assert.equal(listVerbs(server).includes(SMTP_STEP.MAIL), false);
    assert.deepEqual(server.messages, []);
  });

  test('refuses a trusted certificate of another host before the envelope with "tls"', async (t) => {
    const foreign = createCertificate(FOREIGN_HOST);

    trustCertificate(t, foreign.cert);

    const server = await createSmtpServer(t, { certificate: foreign });
    const { send } = openChannel(server);
    const error = await rejectionOf(send());

    assert.deepEqual([error.code, error.originalCode], ['ESOCKET', 'ERR_TLS_CERT_ALTNAME_INVALID']);
    assert.deepEqual(classifyEmailError(error), { kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' });
    assert.equal(listVerbs(server).includes(SMTP_STEP.MAIL), false);
    assert.deepEqual(server.messages, []);
  });
});

describe('emailChannel.send: AUTH', () => {
  test('logs in over TLS when a user is set', async (t) => {
    const server = await openTlsServer(t, { isAuthOffered: true });
    const { send } = openChannel(server, { user: SMTP_USER });

    await send();

    assert.deepEqual(server.logins, [{ user: SMTP_USER, password: SMTP_PASSWORD, isSecure: true }]);
    assert.equal(server.messages.length, 1);
  });

  test('sends no AUTH without a user, even to a server that offers it', async (t) => {
    const server = await openTlsServer(t, { isAuthOffered: true });
    const { send } = openChannel(server);

    await send();

    assert.equal(listVerbs(server).includes(SMTP_STEP.AUTH), false);
    assert.equal(server.messages.length, 1);
  });

  test('takes a refused login for "auth"', async (t) => {
    const server = await openTlsServer(t, {
      isAuthOffered: true,
      replies: { [SMTP_STEP.AUTH]: '535 5.7.8 Error: authentication failed: bad credentials' },
    });
    const { send } = openChannel(server, { user: SMTP_USER });
    const error = await rejectionOf(send());

    assert.deepEqual(classifyEmailError(error), { kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' });
    assert.equal(listVerbs(server).includes(SMTP_STEP.MAIL), false);
  });
});

describe('emailChannel.send: refusals of the server', () => {
  const REFUSALS = [
    {
      what: '550 5.1.1 on RCPT is permanent: the recipient does not exist',
      step: SMTP_STEP.RCPT,
      reply: `550 5.1.1 <${RECIPIENT}>: Recipient address rejected: User unknown in virtual mailbox table`,
      failure: { kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient' },
    },
    {
      what: '451 on RCPT is temporary',
      step: SMTP_STEP.RCPT,
      reply: `451 4.3.0 <${RECIPIENT}>: Temporary lookup failure`,
      failure: { kind: CHANNEL_FAILURE.TEMPORARY, reason: null },
    },
    {
      what: '550 5.7.1 on RCPT is a refusal of the sender: a policy of the relay, not the recipient',
      step: SMTP_STEP.RCPT,
      reply: `550 5.7.1 <${RECIPIENT}>: Relay access denied`,
      failure: { kind: CHANNEL_FAILURE.REFUSED, reason: 'sender' },
    },
    {
      what: '550 5.1.0 on RCPT that names the From address is a refusal of the sender: Postfix checks an unlisted sender there',
      step: SMTP_STEP.RCPT,
      reply: `550 5.1.0 <${FROM}>: Sender address rejected: User unknown in virtual mailbox table`,
      failure: { kind: CHANNEL_FAILURE.REFUSED, reason: 'sender' },
    },
    {
      what: '550 on MAIL FROM is a refusal of the sender',
      step: SMTP_STEP.MAIL,
      reply: '550 5.7.0 Mail relay denied',
      failure: { kind: CHANNEL_FAILURE.REFUSED, reason: 'sender' },
    },
    {
      what: '421 on EHLO is a refusal of the client',
      step: SMTP_STEP.EHLO,
      reply: '421 4.7.0 Try again later, closing connection. (EHLO)',
      failure: { kind: CHANNEL_FAILURE.REFUSED, reason: 'client' },
    },
  ];

  REFUSALS.forEach(({
    what,
    step,
    reply,
    failure,
  }) => {
    test(what, async (t) => {
      const server = await openTlsServer(t, { replies: { [step]: reply } });
      const { send } = openChannel(server);
      const error = await rejectionOf(send());

      assert.deepEqual(classifyEmailError(error), failure);
      assert.deepEqual(server.messages, []);
    });
  });

  test('names the refused recipient', async (t) => {
    const server = await openTlsServer(t, { replies: { [SMTP_STEP.RCPT]: '550 5.1.1 User unknown' } });
    const { send } = openChannel(server);
    const error = await rejectionOf(send());

    assert.equal(error.code, 'EENVELOPE');
    assert.equal(error.responseCode, 550);
    assert.deepEqual(error.rejected, [RECIPIENT]);
  });
});

describe('emailChannel.send: the recipient', () => {
  // Each a stored address the format of an email takes, and the one mailbox it goes to.
  const SEPARATED = [
    ['anna,bob@example.com', '"anna,bob"@example.com'],
    ['anna;bob@example.com', '"anna;bob"@example.com'],
    ['anna<bob@example.com>', '"anna bob"@example.com'],
  ];

  test('sends to the stored address as one mailbox, its local part quoted: no part of it becomes a recipient of its own', async (t) => {
    const server = await openTlsServer(t);
    const { send } = openChannel(server);

    await mapSeries(SEPARATED, ([recipient]) => send(MESSAGE, recipient));

    const mailboxes = SEPARATED.map(([, mailbox]) => mailbox);

    assert.deepEqual(listArguments(server, SMTP_STEP.RCPT), mailboxes.map((mailbox) => `TO:<${mailbox}>`));
    assert.deepEqual(server.messages.map(({ to }) => to), mailboxes.map((mailbox) => [mailbox]));
    assert.deepEqual(server.messages.map(({ data }) => readMessageHeader(data, 'To')), mailboxes.map((mailbox) => `<${mailbox}>`));
    assert.equal(listArguments(server, SMTP_STEP.RCPT).includes(`TO:<${SPLIT_RECIPIENT}>`), false);
  });
});

describe('emailChannel.send: the message', () => {
  test('is marked Auto-Submitted, goes from the name of the app and holds a plain text and an HTML part', async (t) => {
    const server = await openTlsServer(t);
    const { config, run, send } = openChannel(server);
    const message = run(() => renderNotification({
      type: NOTIFICATION_TYPE.USER_WELCOME,
      channel: NOTIFICATION_CHANNEL.EMAIL,
      payload: NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_WELCOME].example,
      locale: LOCALE.EN,
    }));

    await send(message);

    const [{ data }] = server.messages;
    const fromRegExp = new RegExp(`^"?${escapeRegExp(config.app.nameFormatted)}"? <${escapeRegExp(FROM)}>$`);

    assert.equal(readMessageHeader(data, 'Auto-Submitted'), 'auto-generated');
    assert.match(readMessageHeader(data, 'From'), fromRegExp);
    assert.equal(readMessageHeader(data, 'To'), RECIPIENT);
    assert.equal(readMessageHeader(data, 'Subject'), message.subject);
    assert.match(readMessageHeader(data, 'Content-Type'), /^multipart\/alternative;/);
    assert.match(data, /Content-Type: text\/plain; charset=utf-8/);
    assert.match(data, /Content-Type: text\/html; charset=utf-8/);
  });
});
