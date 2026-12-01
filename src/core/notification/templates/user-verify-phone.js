import { getContext } from '#core/context/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { composeSms } from '#core/notification/sms.js';
import { LOCALE } from '#enums/locale.js';
import { isNonEmptyString } from '#utils/type.js';

// The name of the app is cut before the line of the origin goes: below this many characters it would tell nobody whose
// code it is.
const APP_NAME_MIN_LENGTH = 8;

// The code opens the text, which a locked phone shows; the last line binds it to the site, "@<host> #<code>", so a
// browser fills it in there and nowhere else.
const TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    code: (code, app) => `${code} is your ${app} code. Do not share it.`,
  }),
  [LOCALE.UK]: Object.freeze({
    code: (code, app) => `${code} — ваш код ${app}. Нікому його не кажіть.`,
  }),
});

const ORIGIN_SEPARATOR = '\n\n';

function readTexts(locale) {
  return TEXTS[resolveLocale(locale)];
}

function bindToOrigin(text, host, code) {
  return `${text}${ORIGIN_SEPARATOR}@${host} #${code}`;
}

// The number the code confirms is the one the message goes to: notify() takes it as to.phone.
export default Object.freeze({
  isAddressable: true,

  example: Object.freeze({ secret: Object.freeze({ code: '012345' }), ttlMinutes: 10 }),

  // A payload without its code, such as a row past its final status, has nothing to send.
  sms(payload, locale) {
    const code = payload?.secret?.code;

    if (!isNonEmptyString(code)) {
      return null;
    }

    const { app } = getContext().config;
    const texts = readTexts(locale);
    const { hostname } = new URL(app.url);

    return {
      text: composeSms([
        (name) => bindToOrigin(texts.code(code, name), hostname, code),
        (name) => texts.code(code, name),
      ], app.nameFormatted, { minPartLength: APP_NAME_MIN_LENGTH }),
    };
  },
});
