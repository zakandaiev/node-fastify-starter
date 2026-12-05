import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { formatDateTime, resolveLocale } from '#core/notification/locale.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { LOCALE } from '#enums/locale.js';
import { omit } from '#utils/object.js';
import { toTrimmedText } from '#utils/string.js';
import { toIpAddress } from '#utils/validate.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'New sign-in method linked to your account',
    summaryTitle: 'New sign-in method linked',
    linked: (app, provider) => (provider
      ? `${provider} was linked to your ${app} account: you can sign in with it now.`
      : `A new sign-in method was linked to your ${app} account.`),
    summary: (provider) => (provider
      ? `${provider} was linked to your account. If it was not you, end the sessions you do not recognize.`
      : 'A new sign-in method was linked to your account. If it was not you, end the sessions you do not recognize.'),
    provider: 'Sign-in method',
    time: 'Time',
    ip: 'IP address',
    advice: 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away.',
    notMe: 'It was not me',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'До вашого облікового запису прив’язано новий спосіб входу',
    summaryTitle: 'Прив’язано новий спосіб входу',
    linked: (app, provider) => (provider
      ? `До вашого облікового запису ${app} прив’язано ${provider}: тепер через нього можна входити.`
      : `До вашого облікового запису ${app} прив’язано новий спосіб входу.`),
    summary: (provider) => (provider
      ? `До облікового запису прив’язано ${provider}. Якщо це не ви, завершіть сесії, яких не впізнаєте.`
      : 'До облікового запису прив’язано новий спосіб входу. Якщо це не ви, завершіть сесії, яких не впізнаєте.'),
    provider: 'Спосіб входу',
    time: 'Час',
    ip: 'IP-адреса',
    advice: 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте.',
    notMe: 'Це не я',
  }),
});

// A lock screen shows a push, and FCM and APNs read it in clear: it names no IP of the request.
const PUSH_HIDDEN_FIELDS = Object.freeze(['ip']);

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

function web(payload, locale) {
  const { notification } = getContext().config;
  const texts = readTexts(locale);

  return {
    title: texts.summaryTitle,
    body: texts.summary(toTrimmedText(payload?.providerName)),
    url: notification.links.sessions,
  };
}

export default Object.freeze({
  example: Object.freeze({
    providerName: 'Google',
    ip: '203.0.113.7',
    linkedAt: '2026-11-28T10:15:00.000Z',
  }),

  web,

  email(payload, locale, { timeZone } = {}) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);
    const providerName = toTrimmedText(payload?.providerName);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.linked(app.nameFormatted, providerName) },
      {
        type: EMAIL_BLOCK.FACTS,
        rows: [
          { label: texts.provider, value: providerName },
          { label: texts.time, value: formatDateTime(payload?.linkedAt, { locale, timeZone }) },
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
    const providerName = toTrimmedText(payload?.providerName);

    return composeTelegram(texts.summaryTitle, [texts.linked(app.nameFormatted, providerName), texts.advice], {
      url: notification.links.sessions,
    });
  },

  push(payload, locale) {
    return web(omit(payload, PUSH_HIDDEN_FIELDS), locale);
  },
});
