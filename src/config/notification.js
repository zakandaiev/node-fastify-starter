import { isTwilioServiceSid } from '#config/env.js';
import { TELEGRAM_API_URL } from '#config/telegram.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { normalizeEmail } from '#utils/string.js';

const TWILIO_API_URL = 'https://api.twilio.com/2010-04-01';

const KYIVSTAR_TOKEN_URL = 'https://api-gateway.kyivstar.ua/idp/oauth2/token';

// The production server; its test servers are /sandbox/rest/v1 and /mock/rest/v1 of the same host, named by
// APP_SMS_KYIVSTAR_API_URL.
const KYIVSTAR_API_URL = 'https://api-gateway.kyivstar.ua/rest/v1';

// Without a user the mail goes without AUTH, as to a relay that lets the address of the app in.
function readEmail(env) {
  if (!env.APP_SMTP_HOST) {
    return null;
  }

  return Object.freeze({
    host: env.APP_SMTP_HOST,
    port: env.APP_SMTP_PORT,
    user: env.APP_SMTP_USER ?? null,
    password: env.APP_SMTP_PASSWORD ?? null,
    from: normalizeEmail(env.APP_SMTP_FROM),
  });
}

// A Messaging Service picks the sender itself: the sender is that service or a number or name of the account.
function readTwilio(env) {
  if (!env.APP_SMS_TWILIO_ACCOUNT_SID) {
    return null;
  }

  const sender = env.APP_SMS_TWILIO_FROM;
  const isService = isTwilioServiceSid(sender);

  return Object.freeze({
    apiUrl: TWILIO_API_URL,
    accountSid: env.APP_SMS_TWILIO_ACCOUNT_SID,
    authToken: env.APP_SMS_TWILIO_AUTH_TOKEN,
    from: isService
      ? null
      : sender,
    messagingServiceSid: isService
      ? sender
      : null,
  });
}

// The sender name is kept as typed: the network tells "Alpha" from "alpha".
function readKyivstar(env) {
  if (!env.APP_SMS_KYIVSTAR_CLIENT_ID) {
    return null;
  }

  return Object.freeze({
    tokenUrl: KYIVSTAR_TOKEN_URL,
    apiUrl: env.APP_SMS_KYIVSTAR_API_URL ?? KYIVSTAR_API_URL,
    clientId: env.APP_SMS_KYIVSTAR_CLIENT_ID,
    clientSecret: env.APP_SMS_KYIVSTAR_CLIENT_SECRET,
    from: env.APP_SMS_KYIVSTAR_FROM,
  });
}

function readTelegram(env) {
  if (!env.APP_TELEGRAM_BOT_TOKEN) {
    return null;
  }

  return Object.freeze({
    apiUrl: TELEGRAM_API_URL,
    botToken: env.APP_TELEGRAM_BOT_TOKEN,
    botUsername: env.APP_TELEGRAM_BOT_USERNAME,
  });
}

export function createNotificationConfig(env) {
  return Object.freeze({
    // The email channel is on when its settings are there, null otherwise.
    email: readEmail(env),

    sms: Object.freeze({
      // A provider is on when its settings are there, null otherwise; the channel is on with any of them.
      providers: Object.freeze({
        [NOTIFICATION_PROVIDER.KYIVSTAR]: readKyivstar(env),
        [NOTIFICATION_PROVIDER.TWILIO]: readTwilio(env),
      }),

      // The order a message tries the providers in: the next one takes what the one before could not send.
      failover: Object.freeze([NOTIFICATION_PROVIDER.KYIVSTAR, NOTIFICATION_PROVIDER.TWILIO]),

      // The countries an SMS may go to, as the first digits of the number after "+": every SMS is paid for, and a number
      // of a premium range is how a flood of codes turns into a bill. "1" alone would take the Caribbean too.
      callingCodes: Object.freeze(['380']),
    }),

    telegram: Object.freeze({
      // The bot the users link their chats to is on when its settings are there, null otherwise.
      providers: Object.freeze({
        [NOTIFICATION_PROVIDER.TELEGRAM]: readTelegram(env),
      }),

      failover: Object.freeze([NOTIFICATION_PROVIDER.TELEGRAM]),

      // A deep link links a chat this long after it was made.
      linkTtl: '10m',

      // The largest update the webhook of the bot reads: a message of 4096 characters with its entities, and the message
      // it replies to.
      webhookBodyLimit: 256 * 1024,
    }),

    // The language of a notification when neither the user nor its payload names one the templates are written in.
    defaultLocale: LOCALE.EN,

    // Paths of the site the notifications point to, joined to config.app.url.
    links: Object.freeze({
      home: '/',
      sessions: '/settings/sessions',
      email: '/settings/email',
      telegram: '/settings/notifications',
      apiKeys: '/settings/api-keys',
    }),

    // Each step of a send waits at most this long: DNS, the connection, the greeting, every reply of the server, each call
    // of a provider. Far below config.worker.lease, which the send of a claimed row must not outlive, and above the 10 s
    // connect deadline of fetch(): a provider that never takes the connection is then one surely not sent to, and the
    // next provider sends.
    channelTimeout: '20s',

    // An access token of a provider is fetched again this long before it expires: a send that starts just before the end
    // must not carry a token that ends on its way.
    tokenRefreshMargin: '5m',

    // An access token whose answer names no life is kept as if it lived this long.
    defaultTokenLife: '5m',
  });
}
