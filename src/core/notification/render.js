import { resolveLocale, resolveTimeZone } from '#core/notification/locale.js';
import { findNotificationTemplate } from '#core/notification/templates/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import { inspect } from 'node:util';

const SIGNATURE = 'renderNotification({ type, channel, payload, locale, timeZone })';

// What a message of each channel must hold: a template that leaves one out fails here, before anything is sent.
const MESSAGE_FIELDS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: Object.freeze(['title', 'body']),
  [NOTIFICATION_CHANNEL.EMAIL]: Object.freeze(['subject', 'text', 'html']),
});

function findMessageFault(channel, message) {
  if (!isObject(message)) {
    return 'an object or null';
  }

  const field = MESSAGE_FIELDS[channel].find((key) => !isNonEmptyString(message[key]));

  if (field) {
    return `a non-empty string "${field}"`;
  }

  const isSitePath = message.url === null || isSafeRedirectPath(message.url);

  return channel === NOTIFICATION_CHANNEL.WEB && !isSitePath
    ? 'a "url" that is a path of the site or null'
    : null;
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
