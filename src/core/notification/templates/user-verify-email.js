import { getContext } from '#core/context/index.js';
import { composeEmail, EMAIL_BLOCK } from '#core/notification/email.js';
import { formatMinutes, resolveLocale } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { isNonEmptyString } from '#utils/type.js';

// The code stays out of the subject, which a locked phone shows to whoever holds it.
const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    title: 'Confirm your email',
    intro: (app) => `Type this code in ${app} to confirm this email address:`,
    expiry: (minutes) => (minutes ? `The code expires in ${minutes}.` : 'The code expires in a few minutes.'),
    ignore: 'If you did not ask for it, ignore this email: without the code the address joins no account.',
  }),
  [LOCALE.UK]: Object.freeze({
    title: 'Підтвердьте вашу пошту',
    intro: (app) => `Введіть цей код у ${app}, щоб підтвердити цю адресу пошти:`,
    expiry: (minutes) => (minutes ? `Термін дії коду — ${minutes}.` : 'Код діє кілька хвилин.'),
    ignore: 'Якщо ви його не запитували, проігноруйте цей лист: без коду адресу не буде додано до жодного облікового запису.',
  }),
});

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

// The address the code confirms is the one the email goes to: notify() takes it as to.email.
export default Object.freeze({
  isAddressable: true,

  example: Object.freeze({ secret: Object.freeze({ code: '012345' }), ttlMinutes: 10 }),

  // A payload without its code, such as a row past its final status, has nothing to send.
  email(payload, locale) {
    const code = payload?.secret?.code;

    if (!isNonEmptyString(code)) {
      return null;
    }

    const { app } = getContext().config;
    const texts = readTexts(locale);

    return composeEmail(texts.title, [
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.intro(app.nameFormatted) },
      { type: EMAIL_BLOCK.CODE, code },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.expiry(formatMinutes(payload.ttlMinutes, { locale })) },
      { type: EMAIL_BLOCK.PARAGRAPH, text: texts.ignore },
    ], { locale });
  },
});
