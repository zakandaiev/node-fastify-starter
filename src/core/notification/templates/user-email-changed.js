import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { formatDateTime, resolveLocale } from '#core/notification/locale.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { LOCALE } from '#enums/locale.js';
import { omit } from '#utils/object.js';
import { maskEmail } from '#utils/string.js';
import { toIpAddress, toValidEmail } from '#utils/validate.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'The email of your account was changed',
    summaryTitle: 'Email changed',
    changed: (app, email) => (email
      ? `The email of your ${app} account was changed to ${email}. Mail of the account goes there now.`
      : `The email of your ${app} account was changed. Mail of the account goes to the new address now.`),
    summary: (email) => (email
      ? `The email of your account is now ${email}. If it was not you, end the sessions you do not recognize.`
      : 'The email of your account was changed. If it was not you, end the sessions you do not recognize.'),
    email: 'New email',
    time: 'Time',
    ip: 'IP address',
    advice: 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away: whoever holds the new address can sign in to the account.',
    notMe: 'It was not me',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'Пошту вашого облікового запису змінено',
    summaryTitle: 'Пошту змінено',
    changed: (app, email) => (email
      ? `Пошту вашого облікового запису ${app} змінено на ${email}. Листи облікового запису тепер ідуть туди.`
      : `Пошту вашого облікового запису ${app} змінено. Листи облікового запису тепер ідуть на нову адресу.`),
    summary: (email) => (email
      ? `Пошта вашого облікового запису тепер ${email}. Якщо це не ви, завершіть сесії, яких не впізнаєте.`
      : 'Пошту вашого облікового запису змінено. Якщо це не ви, завершіть сесії, яких не впізнаєте.'),
    email: 'Нова пошта',
    time: 'Час',
    ip: 'IP-адреса',
    advice: 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте: той, хто має нову адресу, може увійти в обліковий запис.',
    notMe: 'Це не я',
  }),
});

// A lock screen shows a push, and FCM and APNs read it in clear: it names neither the new email nor the IP.
const PUSH_HIDDEN_FIELDS = Object.freeze(['email', 'ip']);

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

function readEmail(payload) {
  return toValidEmail(payload?.email);
}

function web(payload, locale) {
  const { notification } = getContext().config;
  const texts = readTexts(locale);

  return {
    title: texts.summaryTitle,
    body: texts.summary(readEmail(payload)),
    url: notification.links.sessions,
  };
}

// The email goes to the address the change left, as to.email: its holder may be the one who lost the account. The new
// address is masked there, as that holder may be somebody else by now, and named whole in the inbox and the chat.
export default Object.freeze({
  isAddressable: true,

  example: Object.freeze({
    email: 'anna.new@example.com',
    ip: '203.0.113.7',
    changedAt: '2026-11-30T10:15:00.000Z',
  }),

  web,

  email(payload, locale, { timeZone } = {}) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);
    const email = readEmail(payload);
    const masked = email === null
      ? null
      : maskEmail(email);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.changed(app.nameFormatted, masked) },
      {
        type: EMAIL_BLOCK.FACTS,
        rows: [
          { label: texts.email, value: masked },
          { label: texts.time, value: formatDateTime(payload?.changedAt, { locale, timeZone }) },
          { label: texts.ip, value: toIpAddress(payload?.ip) },
        ],
      },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.advice },
      { type: EMAIL_BLOCK.BUTTON, label: texts.notMe, url: toSiteUrl(notification.links.sessions) },
    ], { locale });
  },

  telegram(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeTelegram(texts.summaryTitle, [texts.changed(app.nameFormatted, readEmail(payload)), texts.advice], {
      url: notification.links.sessions,
    });
  },

  push(payload, locale) {
    return web(omit(payload, PUSH_HIDDEN_FIELDS), locale);
  },
});
