import { LOCALE } from '#enums/locale.js';
import { normalizeEmail } from '#utils/string.js';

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

export function createNotificationConfig(env) {
  return Object.freeze({
    // The email channel is on when its settings are there, null otherwise.
    email: readEmail(env),

    // The language of a notification when neither the user nor its payload names one the templates are written in.
    defaultLocale: LOCALE.EN,

    // Paths of the site the notifications point to, joined to config.app.url.
    links: Object.freeze({
      home: '/',
      sessions: '/settings/sessions',
      email: '/settings/email',
    }),

    // Each step of a send waits at most this long: DNS, the connection, the greeting, every reply of the server. Far
    // below config.worker.lease, which the send of a claimed row must not outlive.
    channelTimeout: '20s',
  });
}
