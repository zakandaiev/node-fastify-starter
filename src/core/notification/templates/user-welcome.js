import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { toSiteUrl } from '#core/notification/link.js';
import { resolveLocale } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { toValidPersonName } from '#utils/person.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: (app) => `Welcome to ${app}`,
    greeting: (name) => (name ? `Hi ${name},` : 'Hi,'),
    ready: 'Your account is ready. We are glad to have you with us.',
    summary: (name) => (name ? `${name}, your account is ready.` : 'Your account is ready.'),
    open: (app) => `Open ${app}`,
  }),
  [LOCALE.UK]: Object.freeze({
    title: (app) => `Ласкаво просимо до ${app}`,
    greeting: (name) => (name ? `Вітаємо, ${name}!` : 'Вітаємо!'),
    ready: 'Ваш обліковий запис готовий. Раді, що ви з нами.',
    summary: (name) => (name ? `${name}, ваш обліковий запис готовий.` : 'Ваш обліковий запис готовий.'),
    open: (app) => `Відкрити ${app}`,
  }),
});

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

export default Object.freeze({
  isMutable: true,

  example: Object.freeze({ firstName: 'Anna' }),

  web(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return {
      title: texts.title(app.nameFormatted),
      body: texts.summary(toValidPersonName(payload?.firstName)),
      url: notification.links.home,
    };
  },

  email(payload, locale) {
    const { app, notification } = getContext().config;
    const texts = readTexts(locale);

    return composeEmail(texts.title(app.nameFormatted), [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.greeting(toValidPersonName(payload?.firstName)) },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.ready },
      { type: EMAIL_BLOCK.BUTTON, label: texts.open(app.nameFormatted), url: toSiteUrl(notification.links.home) },
    ], { locale });
  },
});
