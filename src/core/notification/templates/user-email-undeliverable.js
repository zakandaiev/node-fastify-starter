import { getContext } from '#core/context/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { toValidEmail } from '#utils/validate.js';

const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'Email undeliverable',
    body: (email) => (email
      ? `Mail to ${email} comes back undelivered. Confirm the address again, or set another one.`
      : 'Mail to your email comes back undelivered. Confirm the address again, or set another one.'),
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'Пошта не доходить',
    body: (email) => (email
      ? `Листи на ${email} повертаються недоставленими. Підтвердьте адресу знову або вкажіть іншу.`
      : 'Листи на вашу пошту повертаються недоставленими. Підтвердьте адресу знову або вкажіть іншу.'),
  }),
});

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

// The inbox alone: the address it tells of is the one that refuses mail.
export default Object.freeze({
  example: Object.freeze({ email: 'anna@example.com' }),

  web(payload, locale) {
    const { notification } = getContext().config;
    const texts = readTexts(locale);

    return {
      title: texts.title,
      body: texts.body(toValidEmail(payload?.email)),
      url: notification.links.email,
    };
  },
});
