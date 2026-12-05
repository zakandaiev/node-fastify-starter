import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { formatDateTime, resolveLocale } from '#core/notification/locale.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { LOCALE } from '#enums/locale.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'Telegram unlinked from your account',
    summaryTitle: 'Telegram unlinked',
    unlinked: (app) => `A Telegram chat was unlinked from your ${app} account: the notices of the account no longer go there.`,
    summary: 'A Telegram chat was unlinked from your account. If it was not you, end the sessions you do not recognize.',
    chat: (app) => `This chat no longer gets the notices of your ${app} account. If it was not you, end the sessions you do not recognize.`,
    time: 'Time',
    advice: 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away, then link your chat again in the notification settings.',
    notMe: 'It was not me',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'Від вашого облікового запису відв’язано Telegram',
    summaryTitle: 'Відв’язано Telegram',
    unlinked: (app) => `Від вашого облікового запису ${app} відв’язано чат Telegram: сповіщення облікового запису більше туди не надходять.`,
    summary: 'Від облікового запису відв’язано чат Telegram. Якщо це не ви, завершіть сесії, яких не впізнаєте.',
    chat: (app) => `Цей чат більше не отримує сповіщень вашого облікового запису ${app}. Якщо це не ви, завершіть сесії, яких не впізнаєте.`,
    time: 'Час',
    advice: 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте, а тоді прив’яжіть свій чат знову в налаштуваннях сповіщень.',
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

// The chat that leaves is told at its own address, as to.telegramChatId: once unlinked it is no chat of the user.
export default Object.freeze({
  isAddressable: true,

  example: Object.freeze({ unlinkedAt: '2026-12-01T10:15:00.000Z' }),

  web,

  email(payload, locale, { timeZone } = {}) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.unlinked(app.nameFormatted) },
      {
        type: EMAIL_BLOCK.FACTS,
        rows: [{ label: texts.time, value: formatDateTime(payload?.unlinkedAt, { locale, timeZone }) }],
      },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.advice },
      { type: EMAIL_BLOCK.BUTTON, label: texts.notMe, url: toSiteUrl(notification.links.sessions) },
    ], { locale });
  },

  telegram(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeTelegram(texts.summaryTitle, [texts.chat(app.nameFormatted)], { url: notification.links.sessions });
  },

  push: web,
});
