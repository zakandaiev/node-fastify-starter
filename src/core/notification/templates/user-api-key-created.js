import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { formatDateTime, resolveLocale } from '#core/notification/locale.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { LOCALE } from '#enums/locale.js';
import { omit } from '#utils/object.js';
import { toTrimmedText } from '#utils/string.js';
import { isNonEmptyArray, isString } from '#utils/type.js';

const SCOPE_SEPARATOR = ', ';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'New API key on your account',
    summaryTitle: 'API key created',
    created: (app, name) => (name
      ? `The API key “${name}” was created for your ${app} account: whoever holds it acts for you within its scopes.`
      : `An API key was created for your ${app} account: whoever holds it acts for you within its scopes.`),
    summary: (name) => (name
      ? `The API key “${name}” was created for your account. If it was not you, delete it in the settings of the API keys.`
      : 'An API key was created for your account. If it was not you, delete it in the settings of the API keys.'),
    name: 'Name',
    scopes: 'Scopes',
    time: 'Time',
    advice: 'If it was you, there is nothing to do. If it was not, delete the key in the settings of the API keys right away: ending your sessions leaves a key working.',
    notMe: 'It was not me',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'До вашого облікового запису додано API-ключ',
    summaryTitle: 'Створено API-ключ',
    created: (app, name) => (name
      ? `Для вашого облікового запису ${app} створено API-ключ «${name}»: хто його має, діє від вашого імені в межах його дозволів.`
      : `Для вашого облікового запису ${app} створено API-ключ: хто його має, діє від вашого імені в межах його дозволів.`),
    summary: (name) => (name
      ? `Для облікового запису створено API-ключ «${name}». Якщо це не ви, видаліть його в налаштуваннях API-ключів.`
      : 'Для облікового запису створено API-ключ. Якщо це не ви, видаліть його в налаштуваннях API-ключів.'),
    name: 'Назва',
    scopes: 'Дозволи',
    time: 'Час',
    advice: 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу видаліть ключ у налаштуваннях API-ключів: завершення сесій ключ не зупиняє.',
    notMe: 'Це не я',
  }),
});

// A lock screen shows a push, and FCM and APNs read it in clear: it names no key by the name its maker typed.
const PUSH_HIDDEN_FIELDS = Object.freeze(['name']);

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

function readScopes(value) {
  return isNonEmptyArray(value) && value.every((scope) => isString(scope))
    ? value.join(SCOPE_SEPARATOR)
    : null;
}

function web(payload, locale) {
  const { notification } = getContext().config;
  const texts = readTexts(locale);

  return {
    title: texts.summaryTitle,
    body: texts.summary(toTrimmedText(payload?.name)),
    url: notification.links.apiKeys,
  };
}

// Only a session of the account makes a key, and ending the sessions leaves the key working: whoever did not make it is
// sent to the page of the keys, where it is deleted.
export default Object.freeze({
  example: Object.freeze({ name: 'Nightly import', scopes: Object.freeze(['users:read']), createdAt: '2026-12-03T10:15:00.000Z' }),

  web,

  email(payload, locale, { timeZone } = {}) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.created(app.nameFormatted, null) },
      {
        type: EMAIL_BLOCK.FACTS,
        rows: [
          { label: texts.name, value: toTrimmedText(payload?.name) },
          { label: texts.scopes, value: readScopes(payload?.scopes) },
          { label: texts.time, value: formatDateTime(payload?.createdAt, { locale, timeZone }) },
        ],
      },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.advice },
      { type: EMAIL_BLOCK.BUTTON, label: texts.notMe, url: toSiteUrl(notification.links.apiKeys) },
    ], { locale });
  },

  telegram(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeTelegram(texts.summaryTitle, [texts.created(app.nameFormatted, toTrimmedText(payload?.name)), texts.advice], {
      url: notification.links.apiKeys,
    });
  },

  push(payload, locale) {
    return web(omit(payload, PUSH_HIDDEN_FIELDS), locale);
  },
});
