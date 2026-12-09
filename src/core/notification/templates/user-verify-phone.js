import { getContext } from '#core/context/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { composeSms } from '#core/notification/sms.js';
import { LOCALE } from '#enums/locale.js';
import { isNonEmptyString } from '#utils/type.js';

const APP_NAME_MIN_LENGTH = 8;

// The last line, "@<host> #<code>", binds the code to the site (origin-bound one-time codes): a browser fills it in there
// and nowhere else.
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

export default Object.freeze({
  isAddressable: true,

  example: Object.freeze({ secret: Object.freeze({ code: '012345' }), ttlMinutes: 10 }),

  sms(payload, locale) {
    const code = payload?.secret?.code;

    if (!isNonEmptyString(code)) {
      return null;
    }

    const { app } = getContext().config;
    const texts = readTexts(locale);
    const { hostname } = new URL(app.siteUrl);

    return {
      text: composeSms([
        (name) => bindToOrigin(texts.code(code, name), hostname, code),
        (name) => texts.code(code, name),
      ], app.nameFormatted, { minPartLength: APP_NAME_MIN_LENGTH }),
    };
  },
});
