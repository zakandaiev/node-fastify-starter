import { createAppConfig } from '#config/app.js';
import {
  isTwilioServiceSid,
  parseFcmServiceAccount,
  parseWebPushPrivateKey,
  readEnvList,
} from '#config/env.js';
import { TELEGRAM_API_URL } from '#config/telegram.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { normalizeEmail, toPunycodeEmail } from '#utils/string.js';
import { isLoopbackHostname } from '#utils/validate.js';

const TWILIO_API_URL = 'https://api.twilio.com/2010-04-01';

const KYIVSTAR_TOKEN_URL = 'https://api-gateway.kyivstar.ua/idp/oauth2/token';

const KYIVSTAR_API_URL = 'https://api-gateway.kyivstar.ua/rest/v1';

const FCM_API_URL = 'https://fcm.googleapis.com/v1';

const FCM_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const HTTPS_PROTOCOL = 'https:';
const MAILTO_SCHEME = 'mailto:';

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

function readFcm(env) {
  if (!env.APP_PUSH_FCM_SERVICE_ACCOUNT) {
    return null;
  }

  return Object.freeze({
    apiUrl: FCM_API_URL,
    tokenUrl: FCM_TOKEN_URL,
    ...parseFcmServiceAccount(env.APP_PUSH_FCM_SERVICE_ACCOUNT),
  });
}

// RFC 8292 asks for an https or a mailto: URL, and Apple refuses every push of an http or a loopback one. A mailto: URL
// takes a domain in punycode (RFC 6068).
function readWebPushSubject(env) {
  const { url } = createAppConfig(env);
  const { protocol, hostname } = new URL(url);
  const [adminEmail] = readEnvList(env.APP_ADMIN_EMAILS);

  if ((protocol === HTTPS_PROTOCOL && !isLoopbackHostname(hostname)) || adminEmail === undefined) {
    return url;
  }

  return `${MAILTO_SCHEME}${toPunycodeEmail(adminEmail)}`;
}

export function readWebPushSettings(env) {
  if (!env.APP_PUSH_WEBPUSH_PRIVATE_KEY) {
    return null;
  }

  return Object.freeze({
    ...parseWebPushPrivateKey(env.APP_PUSH_WEBPUSH_PRIVATE_KEY),
    subject: readWebPushSubject(env),

    // A host here takes its subdomains too: Firefox and Safari are named by the host of their endpoints, since other hosts
    // of their domains are no push services. jmt17 serves Chrome Beta, Dev and Canary.
    allowedHosts: Object.freeze([
      'fcm.googleapis.com',
      'jmt17.google.com',
      'updates.push.services.mozilla.com',
      'web.push.apple.com',
      'notify.windows.com',
    ]),

    // Signed again config.notification.tokenRefreshMargin before its end: a push service refuses a token of more than a
    // day, and Apple asks for a new one no more often than hourly.
    tokenTtl: '12h',

    tokenCacheSize: 1000,
  });
}

export function createNotificationConfig(env) {
  return Object.freeze({
    email: readEmail(env),

    sms: Object.freeze({
      providers: Object.freeze({
        [NOTIFICATION_PROVIDER.KYIVSTAR]: readKyivstar(env),
        [NOTIFICATION_PROVIDER.TWILIO]: readTwilio(env),
      }),

      failover: Object.freeze([NOTIFICATION_PROVIDER.KYIVSTAR, NOTIFICATION_PROVIDER.TWILIO]),

      // The first digits of the number after "+": "1" alone would take the Caribbean too.
      callingCodes: Object.freeze(['380']),
    }),

    telegram: Object.freeze({
      providers: Object.freeze({
        [NOTIFICATION_PROVIDER.TELEGRAM]: readTelegram(env),
      }),

      failover: Object.freeze([NOTIFICATION_PROVIDER.TELEGRAM]),

      linkTtl: '10m',

      // A message of 4096 characters with its entities, and the message it replies to.
      webhookBodyLimit: 256 * 1024,
    }),

    push: Object.freeze({
      providers: Object.freeze({
        [NOTIFICATION_PROVIDER.FCM]: readFcm(env),
        [NOTIFICATION_PROVIDER.WEBPUSH]: readWebPushSettings(env),
      }),

      ttl: '1d',
    }),

    defaultLocale: LOCALE.EN,

    // Joined to config.app.siteUrl.
    links: Object.freeze({
      home: '/',
      sessions: '/settings/sessions',
      email: '/settings/email',
      telegram: '/settings/notifications',
      apiKeys: '/settings/api-keys',
    }),

    // Far below config.worker.lease, which the send of a claimed row must not outlive, and above the 10 s connect deadline
    // of fetch(): a provider that never takes the connection is then one surely not sent to, and the next provider sends.
    channelTimeout: '20s',

    tokenRefreshMargin: '5m',

    defaultTokenLife: '5m',
  });
}
