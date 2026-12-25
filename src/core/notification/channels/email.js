import { getContext } from '#core/context/index.js';
import { createQuery } from '#core/db/query.js';
import { CHANNEL_FAILURE, TLS_FAILURE_CODES } from '#core/notification/channels/failure.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { TABLE } from '#enums/table.js';
import { convertStringToMs } from '#utils/date.js';
import { compact } from '#utils/object.js';
import {
  isArray,
  isNonEmptyArray,
  isNonEmptyString,
  isNumberInRange,
  isObject,
  isPositiveInteger,
  toString,
} from '#utils/type.js';
import { isEmail, toValidEmail } from '#utils/validate.js';
import { domainToASCII } from 'node:url';
import { createTransport } from 'nodemailer';

export const EMAIL_FAILURE_REASON = Object.freeze({
  INVALID_RECIPIENT: 'invalid-recipient',
  AUTH: 'auth',
  TLS: 'tls',
  CLIENT: 'client',
  SENDER: 'sender',
});

const CONTACT_FIELD = 'email';

const MUTED_FIELD = 'isEmailMuted';

const IMPLICIT_TLS_PORT = 465;
const TLS_MIN_VERSION = 'TLSv1.2';
const ADDRESS_SEPARATOR = '@';

// RFC 3834: a vacation responder does not answer an email marked so.
const MESSAGE_HEADERS = Object.freeze({ 'Auto-Submitted': 'auto-generated' });

const ERROR_CODE = Object.freeze({
  ENVELOPE: 'EENVELOPE',
  AUTH: 'EAUTH',
  TLS: 'ETLS',
});

const COMMAND = Object.freeze({
  API: 'API',
  MAIL: 'MAIL FROM',
  RCPT: 'RCPT TO',
});

const HANDSHAKE_COMMANDS = Object.freeze(['CONN', 'EHLO', 'HELO']);

// The classifier takes a mailbox full for a while for one refused for good, so the next delivery clears the mark. The
// address in the condition keeps a code that went to a mistyped new address from marking the stored one.
const MARK_REFUSED_SQL = `
  UPDATE users
  SET email_undeliverable_at = CURRENT_TIMESTAMP(3)
  WHERE id = :userId AND email = :recipient AND email_verified_at IS NOT NULL AND email_undeliverable_at IS NULL
`;
const MARK_DELIVERED_SQL = `
  UPDATE users
  SET email_undeliverable_at = NULL
  WHERE id = :userId AND email = :recipient AND email_undeliverable_at IS NOT NULL
`;

// The code and the command of nodemailer differ at every stage of a session: 421 is matched by the reply alone.
const CLOSING_REPLY_CODE = 421;
const PERMANENT_REPLY_MIN = 500;
const PERMANENT_REPLY_MAX = 599;

// RFC 3463 "class.subject.detail": subject 1 (addressing) and 2 (mailbox) are about the recipient, and so is a reply
// without the status; X.1.7 and X.1.8 are about the sender address, which Postfix answers at RCPT. A policy or a limit
// (5.7.x, 5.4.5) is about the app. " *" takes "550  5.1.1".
const ENHANCED_STATUS_REGEXP = /^\d{3}[ -] *[245]\.(\d{1,3})\.(\d{1,3})\b/;
const ADDRESSING_SUBJECT = 1;
const MAILBOX_SUBJECT = 2;
const RECIPIENT_SUBJECTS = Object.freeze([ADDRESSING_SUBJECT, MAILBOX_SUBJECT]);
const SENDER_ADDRESS_DETAILS = Object.freeze([7, 8]);

// An address in angle brackets is the one a reply refuses: Postfix checks the sender at RCPT too and answers
// "550 5.1.0 <noreply@app.test>: Sender address rejected", a status of the subject of the recipient.
const NAMED_ADDRESS_REGEXP = /<([^<>\s]+@[^<>\s]+)>/g;

function readEhloName(from) {
  const domain = from.slice(from.lastIndexOf(ADDRESS_SEPARATOR) + 1);

  return domainToASCII(domain) || domain;
}

export function createEmailTransportOptions(settings, config) {
  if (!isObject(settings) || !isNonEmptyString(settings.host) || !isPositiveInteger(settings.port) || !isEmail(settings.from)) {
    throw new TypeError('createEmailTransportOptions(settings, config) requires the settings of config.notification.email: a host, a port and a from address');
  }

  const timeout = convertStringToMs(config.notification.channelTimeout);
  const isImplicitTls = settings.port === IMPLICIT_TLS_PORT;

  return compact({
    host: settings.host,
    port: settings.port,
    // Without requireTLS nodemailer goes on in plain text when the server offers no STARTTLS, an offer a man in the
    // middle can strip. 465 speaks TLS from the first byte.
    secure: isImplicitTls,
    requireTLS: !isImplicitTls,
    // The default is the host name of the machine, "[127.0.0.1]" in a container, and a relay may drop that with a 421.
    name: readEhloName(settings.from),
    // The default socketTimeout is 10 minutes, the lease of a claimed row: a send that hung that long would end just as
    // its row went to another attempt.
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: timeout,
    dnsTimeout: timeout,
    auth: isNonEmptyString(settings.user)
      ? { user: settings.user, pass: settings.password }
      : null,
    tls: { minVersion: TLS_MIN_VERSION },
  });
}

function isPermanentReply(code) {
  return isNumberInRange(code, PERMANENT_REPLY_MIN, PERMANENT_REPLY_MAX);
}

function isRecipientStatus(response) {
  const match = ENHANCED_STATUS_REGEXP.exec(toString(response));

  if (!match) {
    return true;
  }

  const subject = Number(match[1]);
  const isSenderAddress = subject === ADDRESSING_SUBJECT && SENDER_ADDRESS_DETAILS.includes(Number(match[2]));

  return RECIPIENT_SUBJECTS.includes(subject) && !isSenderAddress;
}

function isAboutRefused(response, rejected) {
  const refused = (isArray(rejected) ? rejected : []).map((address) => toString(address).toLowerCase());

  return [...toString(response).matchAll(NAMED_ADDRESS_REGEXP)].every(([, named]) => refused.includes(named.toLowerCase()));
}

function isRecipientReply({ response, rejected }) {
  return isRecipientStatus(response) && isAboutRefused(response, rejected);
}

// The command "API" is nodemailer itself: an address isEmail() takes may be none to it, as one with a fullwidth comma.
function isOwnRefusal({ code, command }) {
  return code === ERROR_CODE.ENVELOPE && command === COMMAND.API;
}

// An empty "rejected" of nodemailer means the server refused the MAIL FROM of the app, or the app itself by its address.
function isRecipientRefusal(details) {
  const { code, responseCode, rejected } = details;

  return code === ERROR_CODE.ENVELOPE
    && (isPermanentReply(responseCode) || isOwnRefusal(details))
    && isNonEmptyArray(rejected)
    && isRecipientReply(details);
}

function isTlsRefusal({ code, originalCode }) {
  return code === ERROR_CODE.TLS || [code, originalCode].some((value) => TLS_FAILURE_CODES.includes(value));
}

function readAppRefusal(details) {
  const { code, command, responseCode } = details;

  if (code === ERROR_CODE.AUTH) {
    return EMAIL_FAILURE_REASON.AUTH;
  }

  if (isTlsRefusal(details)) {
    return EMAIL_FAILURE_REASON.TLS;
  }

  if (isOwnRefusal(details)) {
    return EMAIL_FAILURE_REASON.SENDER;
  }

  if (responseCode === CLOSING_REPLY_CODE) {
    return EMAIL_FAILURE_REASON.CLIENT;
  }

  if (!isPermanentReply(responseCode)) {
    return null;
  }

  if (HANDSHAKE_COMMANDS.includes(command)) {
    return EMAIL_FAILURE_REASON.CLIENT;
  }

  const isSenderRefusal = command === COMMAND.MAIL || (command === COMMAND.RCPT && !isRecipientReply(details));

  return code === ERROR_CODE.ENVELOPE && isSenderRefusal
    ? EMAIL_FAILURE_REASON.SENDER
    : null;
}

export function classifyEmailError(error) {
  const details = error ?? {};

  if (isRecipientRefusal(details)) {
    return { kind: CHANNEL_FAILURE.PERMANENT, reason: EMAIL_FAILURE_REASON.INVALID_RECIPIENT };
  }

  const reason = readAppRefusal(details);

  return reason
    ? { kind: CHANNEL_FAILURE.REFUSED, reason }
    : { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
}

// Without a pool a nodemailer transport holds no connection: every message opens one of its own.
const transports = new WeakMap();

function readTransport(config) {
  const { notification } = config;

  if (!transports.has(notification)) {
    transports.set(notification, createTransport(createEmailTransportOptions(notification.email, config)));
  }

  return transports.get(notification);
}

// One recipient for each message: nodemailer resolves a send that some of several recipients refused. An address as a
// string is a list to nodemailer, and "anna,bob@example.com" would go to bob@example.com; as an object it is one
// mailbox or none.
async function send(message, recipient) {
  const { config } = getContext();
  const info = await readTransport(config).sendMail({
    from: { name: config.app.nameFormatted, address: config.notification.email.from },
    to: { name: '', address: recipient },
    subject: message.subject,
    text: message.text,
    html: message.html,
    headers: { ...MESSAGE_HEADERS },
  });

  return { messageId: info.messageId ?? null };
}

async function writeMark(sql, binding) {
  const query = await createQuery(sql, binding).cache({ tables: [TABLE.USERS] }).execute();

  return query.affectedRows() > 0;
}

function markRefused({ userId, recipient }) {
  return writeMark(MARK_REFUSED_SQL, { userId, recipient });
}

async function markDelivered({ userId, user, recipient }) {
  if (!user?.emailUndeliverableAt) {
    return false;
  }

  return writeMark(MARK_DELIVERED_SQL, { userId, recipient });
}

export const emailChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.EMAIL,
  isImmediate: false,
  contact: CONTACT_FIELD,
  isAddressNamed: true,
  mutedField: MUTED_FIELD,
  isEnabled(config) {
    return config.notification.email !== null;
  },
  readRecipient(user, address = null) {
    if (address !== null) {
      return toValidEmail(address);
    }

    return user?.emailVerifiedAt
      ? toValidEmail(user.email)
      : null;
  },
  send,
  classify: classifyEmailError,
  markRefused,
  markDelivered,
  undeliverableType: NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE,
});
