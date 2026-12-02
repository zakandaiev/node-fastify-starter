import { SCHEMA_LIMITS } from '#config/schema.js';
import {
  addToDate,
  fromUnixSeconds,
  isExpired,
  isFuture,
  isPositiveDuration,
  nowUtc,
} from '#utils/date.js';
import { parseFormText } from '#utils/encoding.js';
import { hmac, timingSafeEqual } from '#utils/hash.js';
import {
  isArray,
  isNonEmptyString,
  isPositiveInteger,
  parseJsonObject,
  toNumber,
} from '#utils/type.js';

const SIGNATURE = 'readInitData(initData, { botToken, maxAge, clockSkew })';

// The secret is the HMAC-SHA256 of the token of the bot, keyed by this label.
const SECRET_LABEL = 'WebAppData';
const SECRET_OPTIONS = Object.freeze({ encoding: 'buffer' });

const HASH_FIELD = 'hash';
const AUTH_DATE_FIELD = 'auth_date';
const USER_FIELD = 'user';
const PAIR_SEPARATOR = '=';
const LINE_SEPARATOR = '\n';

// The check a refused initData has failed: the log tells a stale one from a forged one, or from a Mini App of another bot.
const CHECK = Object.freeze({
  FORM: 'form',
  SIGNATURE: 'signature',
  AUTH_DATE: 'auth-date',
  USER: 'user',
});

function refuse(check) {
  return { user: null, failedCheck: check };
}

// Every field but the hash, sorted by name, one "name=value" a line: the signature of a third party, when Telegram sends
// one, is signed too.
function toCheckString(fields) {
  return Object.keys(fields)
    .filter((name) => name !== HASH_FIELD)
    .sort()
    .map((name) => `${name}${PAIR_SEPARATOR}${fields[name]}`)
    .join(LINE_SEPARATOR);
}

function isSigned(fields, botToken) {
  const secret = hmac(botToken, SECRET_LABEL, SECRET_OPTIONS);

  return timingSafeEqual(hmac(toCheckString(fields), secret), fields[HASH_FIELD]);
}

// auth_date is when the Mini App was opened, by the clock of Telegram.
function isFresh(authDateField, { maxAge, clockSkew }) {
  const authDate = fromUnixSeconds(toNumber(authDateField));

  return authDate !== null
    && !isExpired(authDate, maxAge)
    && !isFuture(authDate, addToDate(nowUtc(), clockSkew));
}

// A signed payload without the user, such as the contact a Mini App asks for, signs nobody in.
function readUser(userField) {
  const user = parseJsonObject(userField);

  return isPositiveInteger(user?.id)
    ? user
    : null;
}

// The user a Telegram Mini App was opened by, from its initData as the client got it: { user, failedCheck: null }, or
// { user: null, failedCheck } for initData that does not pass, whatever the client sent in its place.
export function readInitData(initData, { botToken, maxAge, clockSkew } = {}) {
  if (!isNonEmptyString(botToken) || !isPositiveDuration(maxAge) || !isPositiveDuration(clockSkew)) {
    throw new TypeError(`${SIGNATURE} requires the token of the bot, and maxAge and clockSkew, durations above zero`);
  }

  // The limiter reads it before the schema refuses a longer one.
  if (!isNonEmptyString(initData) || initData.length > SCHEMA_LIMITS.initDataMaxLength) {
    return refuse(CHECK.FORM);
  }

  const fields = parseFormText(initData);

  // A name given twice may be read one way here and another way where it was signed.
  if (Object.values(fields).some((value) => isArray(value))) {
    return refuse(CHECK.FORM);
  }

  if (!isSigned(fields, botToken)) {
    return refuse(CHECK.SIGNATURE);
  }

  if (!isFresh(fields[AUTH_DATE_FIELD], { maxAge, clockSkew })) {
    return refuse(CHECK.AUTH_DATE);
  }

  const user = readUser(fields[USER_FIELD]);

  return user === null
    ? refuse(CHECK.USER)
    : { user, failedCheck: null };
}
