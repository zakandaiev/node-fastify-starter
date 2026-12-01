import { getContext } from '#core/context/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'Telegram undeliverable',
    body: 'The bot cannot message your Telegram: it was blocked there. Unblock the bot, or link Telegram again.',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'Telegram не доходить',
    body: 'Бот не може писати у ваш Telegram: його там заблоковано. Розблокуйте бота або прив’яжіть Telegram знову.',
  }),
});

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

// The inbox alone: the chat it tells of is the one that refuses messages.
export default Object.freeze({
  example: Object.freeze({}),

  web(payload, locale) {
    const { notification } = getContext().config;
    const texts = readTexts(locale);

    return {
      title: texts.title,
      body: texts.body,
      url: notification.links.telegram,
    };
  },
});
