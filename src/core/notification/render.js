import { resolveLocale, resolveTimeZone } from '#core/notification/locale.js';
import { SMS_MAX_LENGTH } from '#core/notification/sms.js';
import { findNotificationTemplate } from '#core/notification/templates/index.js';
import { TELEGRAM_MAX_LENGTH } from '#core/telegram/bot-api.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import { inspect } from 'node:util';

const SIGNATURE = 'renderNotification({ type, channel, payload, locale, timeZone })';

// FCM takes 4096 bytes of a whole message and Mozilla's push service 2744 through its bridge to FCM: what a template
// writes keeps within 2048, the rest left to the tags and the data each provider adds.
export const PUSH_MESSAGE_MAX_BYTES = 2048;

// What a message of each channel must hold: a template that leaves one out fails here, before anything is sent.
const MESSAGE_FIELDS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: Object.freeze(['title', 'body']),
  [NOTIFICATION_CHANNEL.EMAIL]: Object.freeze(['subject', 'text', 'html']),
  [NOTIFICATION_CHANNEL.SMS]: Object.freeze(['text']),
  [NOTIFICATION_CHANNEL.TELEGRAM]: Object.freeze(['text']),
  [NOTIFICATION_CHANNEL.PUSH]: Object.freeze(['title', 'body']),
});

const LINKED_CHANNELS = Object.freeze([NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.PUSH]);

// The longest text a channel takes: an SMS of one segment, a message of the Bot API.
const TEXT_MAX_LENGTHS = Object.freeze({
  [NOTIFICATION_CHANNEL.SMS]: SMS_MAX_LENGTH,
  [NOTIFICATION_CHANNEL.TELEGRAM]: TELEGRAM_MAX_LENGTH,
});

function findChannelFault(channel, message) {
  if (LINKED_CHANNELS.includes(channel) && !(message.url === null || isSafeRedirectPath(message.url))) {
    return 'a "url" that is a path of the site or null';
  }

  if (channel === NOTIFICATION_CHANNEL.PUSH && Buffer.byteLength(JSON.stringify(message)) > PUSH_MESSAGE_MAX_BYTES) {
    return `a JSON of at most ${PUSH_MESSAGE_MAX_BYTES} bytes in UTF-8`;
  }

  const maxLength = TEXT_MAX_LENGTHS[channel];

  return maxLength !== undefined && message.text.length > maxLength
    ? `a "text" of at most ${maxLength} characters`
    : null;
}

function findMessageFault(channel, message) {
  if (!isObject(message)) {
    return 'an object or null';
  }

  const field = MESSAGE_FIELDS[channel].find((key) => !isNonEmptyString(message[key]));

  return field
    ? `a non-empty string "${field}"`
    : findChannelFault(channel, message);
}

// The locale and the zone of the user may be anything stored: the template gets one of its own languages and a zone
// the engine knows.
export function renderNotification({
  type,
  channel,
  payload = {},
  locale = null,
  timeZone = null,
} = {}) {
  const template = findNotificationTemplate(type);

  if (!template) {
    throw new TypeError(`${SIGNATURE} has no template for the type ${inspect(type)}`);
  }

  if (!Object.hasOwn(MESSAGE_FIELDS, channel)) {
    throw new TypeError(`${SIGNATURE} does not know the channel ${inspect(channel)}`);
  }

  const render = template[channel];

  if (!isFunction(render)) {
    return null;
  }

  const data = isObject(payload)
    ? payload
    : {};
  const message = render(data, resolveLocale(locale), { timeZone: resolveTimeZone(timeZone) });

  if (message === null) {
    return null;
  }

  const fault = findMessageFault(channel, message);

  if (fault) {
    throw new TypeError(`${SIGNATURE}: the ${channel} message of ${inspect(type)} requires ${fault}`);
  }

  return message;
}
