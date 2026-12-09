import { LOCALE } from '#enums/locale.js';
import { isNonEmptyString } from '#utils/type.js';

const FOREIGN_TAGS = Object.freeze(['de-DE', 'fr-FR', 'es-ES']);

export const UNKNOWN_REGIONAL_LOCALE = FOREIGN_TAGS.find((tag) => !Object.values(LOCALE).includes(new Intl.Locale(tag).language));
export const UNKNOWN_LOCALE = new Intl.Locale(UNKNOWN_REGIONAL_LOCALE).language;

export function hasCode(payload) {
  return isNonEmptyString(payload?.secret?.code);
}
