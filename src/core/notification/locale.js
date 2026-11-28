import { getContext } from '#core/context/index.js';
import { LOCALE } from '#enums/locale.js';
import { isTimeZone, toDate } from '#utils/date.js';
import { isString } from '#utils/type.js';

const LOCALES = Object.freeze(Object.values(LOCALE));

// "uk-UA", "uk_UA" and "UK" all name the language the templates know as "uk".
const SUBTAG_SEPARATOR_REGEXP = /[-_]/;

const FALLBACK_TIME_ZONE = 'UTC';

// The zone is named in the text: without it a recipient cannot match the moment with what they did then.
const DATE_TIME_FORMAT = Object.freeze({
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
});

function readLanguage(candidate) {
  if (!isString(candidate)) {
    return null;
  }

  const [language] = candidate.split(SUBTAG_SEPARATOR_REGEXP, 1);

  return language.trim().toLowerCase();
}

export function resolveLocale(...candidates) {
  const locale = candidates.map(readLanguage).find((language) => LOCALES.includes(language));

  return locale ?? getContext().config.notification.defaultLocale;
}

export function resolveTimeZone(value) {
  return isTimeZone(value)
    ? value
    : FALLBACK_TIME_ZONE;
}

export function formatDateTime(value, { locale, timeZone } = {}) {
  const date = toDate(value);

  if (!date) {
    return null;
  }

  return new Intl.DateTimeFormat(resolveLocale(locale), {
    ...DATE_TIME_FORMAT,
    timeZone: resolveTimeZone(timeZone),
  }).format(date);
}
