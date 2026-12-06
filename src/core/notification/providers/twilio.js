import { fetchUpstream } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  isRefusalByServer,
  ProviderRefusal,
  readProviderAnswer,
  readProviderCode,
} from '#core/notification/providers/failure.js';
import { readWebhookUrl } from '#core/notification/providers/webhook.js';
import { isProviderMessageId } from '#core/outbox/index.js';
import { RAW_BODY } from '#core/schema/form.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { text, uuid } from '#schemas/common/field.js';
import { sortBy } from '#utils/array.js';
import { readSecondsLeft } from '#utils/date.js';
import { encodeUrlPath } from '#utils/encoding.js';
import { hmac, timingSafeEqual } from '#utils/hash.js';
import { toBasicCredentials } from '#utils/header.js';
import { isUuid } from '#utils/id.js';
import { compact } from '#utils/object.js';
import { isNonEmptyString, isString } from '#utils/type.js';

const SERVICE = 'sms-twilio';
const SECURE_PROTOCOL = 'https';
const QUERY_START = '?';

const SIGNATURE_OPTIONS = Object.freeze({ algorithm: 'sha1', encoding: 'base64' });

// Twilio keeps a message in its queue up to this long and drops it after the validity the send names.
const VALIDITY_SECONDS = Object.freeze({ min: 1, max: 36000 });

const DEFAULT_PORTS = Object.freeze({ 'https:': '443', 'http:': '80' });

// A number that cannot be, one that is no mobile, one that answered STOP to our sender: the same message fails again.
const RECIPIENT_CODES = Object.freeze({
  21211: 'invalid-recipient',
  21614: 'not-mobile',
  21610: 'opted-out',
});

const PARAM = Object.freeze({
  TO: 'To',
  FROM: 'From',
  SERVICE: 'MessagingServiceSid',
  BODY: 'Body',
  VALIDITY: 'ValidityPeriod',
  CALLBACK: 'StatusCallback',
  STATUS: 'MessageStatus',
  ERROR_CODE: 'ErrorCode',
  ACCOUNT: 'AccountSid',
  MESSAGE: 'MessageSid',
});

const ERROR_CODE_KEY = 'code';

// The id the address of the callback carries: the signature covers it, so a report names its row by the primary key.
const ROW_PARAM = 'id';

const DELIVERED_STATUSES = Object.freeze(['delivered']);
const UNDELIVERED_STATUSES = Object.freeze(['undelivered', 'failed']);

// The codes of a report that are the app's to fix: a full queue, a suspended account, its texts filtered, its sender not
// registered, a block of the defence against pumping.
const APP_FAILURE_CODES = Object.freeze([30001, 30002, 30007, 30032, 30034, 30450]);

const TEXT_MAX_LENGTH = 64;

function readSender(settings) {
  return settings.messagingServiceSid === null
    ? { [PARAM.FROM]: settings.from }
    : { [PARAM.SERVICE]: settings.messagingServiceSid };
}

// Twilio posts reports only to a public https address: elsewhere the send asks for none.
function readStatusCallback(config, notificationId) {
  return config.app.protocol === SECURE_PROTOCOL
    ? `${readWebhookUrl(config, NOTIFICATION_PROVIDER.TWILIO)}${QUERY_START}${ROW_PARAM}=${notificationId}`
    : null;
}

async function send(message, recipient, {
  settings,
  config,
  notificationId,
  expiresAt,
}) {
  const validity = readSecondsLeft(expiresAt, VALIDITY_SECONDS);
  const body = new URLSearchParams(compact({
    [PARAM.TO]: recipient,
    ...readSender(settings),
    [PARAM.BODY]: message.text,
    [PARAM.VALIDITY]: validity === null
      ? null
      : String(validity),
    [PARAM.CALLBACK]: readStatusCallback(config, notificationId),
  }));
  const answer = await fetchUpstream(`${settings.apiUrl}/Accounts/${encodeUrlPath(settings.accountSid)}/Messages.json`, {
    service: SERVICE,
    method: HTTP_METHOD.POST,
    headers: {
      [HEADER.AUTHORIZATION]: toBasicCredentials(settings.accountSid, settings.authToken),
      [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED,
      [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
    },
    body: body.toString(),
    timeout: config.notification.channelTimeout,
    secrets: [settings.authToken],
  });
  const parsed = readProviderAnswer(answer, { provider: NOTIFICATION_PROVIDER.TWILIO, codeKey: ERROR_CODE_KEY });

  return { providerMessageId: isNonEmptyString(parsed?.sid) ? parsed.sid : null };
}

// By the code of the answer: every refusal of a send is a 400, a number that cannot be as much as a region the account
// has not enabled.
function classifyRefusal(refusal) {
  if (isRefusalByServer(refusal)) {
    return classifyServerRefusal(refusal);
  }

  return Object.hasOwn(RECIPIENT_CODES, refusal.providerCode)
    ? { kind: CHANNEL_FAILURE.PERMANENT, reason: RECIPIENT_CODES[refusal.providerCode] }
    : classifyAppRefusal(refusal);
}

function classify(error) {
  return error instanceof ProviderRefusal
    ? classifyRefusal(error)
    : classifyWayFailure(error);
}

// The address as Twilio was given it, its query included, and the same with the default port written out: either may be
// the one it signed.
function readSignedUrls(config, request) {
  const base = readWebhookUrl(config, NOTIFICATION_PROVIDER.TWILIO);
  const queryIndex = request.url.indexOf(QUERY_START);
  const query = queryIndex === -1
    ? ''
    : request.url.slice(queryIndex);
  const url = new URL(base);
  const withPort = url.port === ''
    ? [`${url.protocol}//${url.host}:${DEFAULT_PORTS[url.protocol]}${url.pathname}${query}`]
    : [];

  return [`${base}${query}`, ...withPort];
}

// Over every parameter of the raw form, decoded and sorted by name, then value, by code units: the parsed body has lost
// those its schema does not name, and Twilio adds parameters without notice. The account is the one of the app, or the
// report is not ours.
function verifyWebhook(request, { settings, config }) {
  const signature = request.headers[HEADER.X_TWILIO_SIGNATURE];

  if (!isNonEmptyString(signature) || !isString(request[RAW_BODY])) {
    return false;
  }

  const params = [...new URLSearchParams(request[RAW_BODY])];
  const account = params.find(([name]) => name === PARAM.ACCOUNT);

  if (account?.[1] !== settings.accountSid) {
    return false;
  }

  const sorted = sortBy(sortBy(params, ([, value]) => value), ([name]) => name);
  const signed = sorted.map(([name, value]) => `${name}${value}`).join('');

  return readSignedUrls(config, request)
    .some((url) => timingSafeEqual(hmac(`${url}${signed}`, settings.authToken, SIGNATURE_OPTIONS), signature));
}

function readMessageId(body) {
  const id = body?.[PARAM.MESSAGE];

  return isProviderMessageId(id)
    ? id
    : null;
}

function readFailureReason(status, code) {
  return code === null
    ? status
    : `${status}-${code}`;
}

// A status between the first and the last is no report: queued, sent, accepted and the ones Twilio adds later.
function parseWebhook(request) {
  const notificationId = request.query?.[ROW_PARAM];
  const status = request.body?.[PARAM.STATUS];
  const isDelivered = DELIVERED_STATUSES.includes(status);

  if (!isUuid(notificationId) || !(isDelivered || UNDELIVERED_STATUSES.includes(status))) {
    return [];
  }

  const code = readProviderCode(request.body, PARAM.ERROR_CODE);

  return [{
    notificationId,
    providerMessageId: readMessageId(request.body),
    isDelivered,
    reason: isDelivered
      ? null
      : readFailureReason(status, code),
    isAppFailure: !isDelivered && APP_FAILURE_CODES.includes(code),
  }];
}

export const twilioProvider = Object.freeze({
  id: NOTIFICATION_PROVIDER.TWILIO,
  channel: NOTIFICATION_CHANNEL.SMS,
  callingCodes: null,
  maxCalls: 1,
  send,
  classify,
  webhook: Object.freeze({
    mediaType: MEDIA_TYPE.FORM_URLENCODED,
    query: Object.freeze({ [ROW_PARAM]: uuid('The notification the report is of, as the send named it') }),
    body: Object.freeze({
      [PARAM.MESSAGE]: text('The id Twilio gave the message', { maxLength: TEXT_MAX_LENGTH }),
      [PARAM.STATUS]: text('The status the message has reached', { maxLength: TEXT_MAX_LENGTH }),
      [PARAM.ERROR_CODE]: text('The code of the failure of an undelivered message', { maxLength: TEXT_MAX_LENGTH }),
      [PARAM.ACCOUNT]: text('The account of the app', { maxLength: TEXT_MAX_LENGTH }),
    }),
  }),
  verifyWebhook,
  parseWebhook,
});
