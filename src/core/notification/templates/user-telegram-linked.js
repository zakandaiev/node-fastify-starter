import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { formatDateTime, resolveLocale } from '#core/notification/locale.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { LOCALE } from '#enums/locale.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'Telegram linked to your account',
    summaryTitle: 'Telegram linked',
    linked: (app) => `A Telegram chat was linked to your ${app} account: the notices of the account go there now.`,
    summary: 'A Telegram chat was linked to your account. If it was not you, end the sessions you do not recognize and unlink the chat.',
    chat: (app) => `This chat gets the notices of your ${app} account now. You can unlink it in the notification settings, or by sending /stop here.`,
    time: 'Time',
    advice: 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away, then unlink the chat in the notification settings.',
    notMe: 'It was not me',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'До вашого облікового запису прив’язано Telegram',
    summaryTitle: 'Прив’язано Telegram',
    linked: (app) => `До вашого облікового запису ${app} прив’язано чат Telegram: сповіщення облікового запису тепер надходять туди.`,
    summary: 'До облікового запису прив’язано чат Telegram. Якщо це не ви, завершіть сесії, яких не впізнаєте, і відв’яжіть чат.',
    chat: (app) => `Цей чат тепер отримує сповіщення вашого облікового запису ${app}. Відв’язати його можна в налаштуваннях сповіщень або надіславши тут /stop.`,
    time: 'Час',
    advice: 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте, а тоді відв’яжіть чат у налаштуваннях сповіщень.',
    notMe: 'Це не я',
  }),
});

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

function web(payload, locale) {
  const { notification } = getContext().config;
  const texts = readTexts(locale);

  return {
    title: texts.summaryTitle,
    body: texts.summary,
    url: notification.links.sessions,
  };
}

// Only a session of the account makes the link a chat is linked by: a chat the user did not link means a session that is
// not theirs. The chat itself hears where its notices come from.
export default Object.freeze({
  example: Object.freeze({ linkedAt: '2026-12-01T10:15:00.000Z' }),

  web,

  email(payload, locale, { timeZone } = {}) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.linked(app.nameFormatted) },
      {
        type: EMAIL_BLOCK.FACTS,
        rows: [{ label: texts.time, value: formatDateTime(payload?.linkedAt, { locale, timeZone }) }],
      },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.advice },
      { type: EMAIL_BLOCK.BUTTON, label: texts.notMe, url: toSiteUrl(notification.links.sessions) },
    ], { locale });
  },

  telegram(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeTelegram(texts.summaryTitle, [texts.chat(app.nameFormatted)], { url: notification.links.telegram });
  },

  push: web,
});
