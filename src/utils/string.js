import {
  isNonNegativeInteger,
  isNumberInRange,
  isObject,
  isString,
  toNumber,
  toString,
} from '#utils/type.js';
import { domainToASCII, domainToUnicode } from 'node:url';
import { inspect } from 'node:util';

const SPACE = ' ';
const WHITESPACE_REGEXP = /^\s$/;
const WHITESPACE_RUN_REGEXP = /\s+/g;

const HTML_ESCAPES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
});
const HTML_ESCAPE_REGEXP = /[&<>"']/g;

const HTML_ENTITIES = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': SPACE,
});
const HTML_ENTITY_REGEXP = /&(?:amp|lt|gt|quot|#39|nbsp);/g;

const XML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
});
const XML_ENTITY_REGEXP = /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([\dA-Fa-f]+));/g;
const DECIMAL_RADIX = 10;
const HEX_RADIX = 16;
// The characters of XML 1.0: a reference to any other, NUL or a lone surrogate among them, is not well-formed.
const XML_CHAR_RANGES = Object.freeze([
  [0x9, 0xA],
  [0xD, 0xD],
  [0x20, 0xD7FF],
  [0xE000, 0xFFFD],
  [0x10000, 0x10FFFF],
]);

const REGEXP_SYNTAX_REGEXP = /[\\^$.*+?()[\]{}|/]/g;
const LIKE_SYNTAX_REGEXP = /[\\%_]/g;

const TAG_OPEN = '<';
const TAG_CLOSE = '>';
const END_TAG_OPEN = '</';
const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';
// "<!-->" is a complete comment: its closing "-->" shares the dashes with the opening "<!--".
const COMMENT_CLOSE_OFFSET = 2;
const ATTRIBUTE_ASSIGNMENT = '=';
const ATTRIBUTE_QUOTES = Object.freeze(['"', "'"]);
const MARKUP_LEAD_REGEXP = /^[a-z/!?]$/i;
const TAG_NAME_REGEXP = /^<\/?([a-z][^\s/>]*)/i;

const RAW_TEXT_TAGS = new Set(['script', 'style']);

const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn',
  'em', 'font', 'i', 'ins', 'kbd', 'mark', 'nobr', 'q', 'rp', 'rt', 'ruby', 's', 'samp',
  'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
]);

const ADDRESS_TAIL_REGEXP = /[?#]/;
// "/^" begins a pattern, not a path.
const ADDRESS_IN_TEXT_REGEXP = /(?<=[A-Za-z][A-Za-z\d+.-]{0,31}):\/\/\S+|(?<=(["'`]))\/(?!\^)(?:(?!\1)[^\s?#])*[?#]\S*/g;
const FRAME_POSITION_REGEXP = /:\d+:\d+$/;
const CLOSING_MARKS = Object.freeze([')', ']', '}', "'", '"', '`', '>', ',', '.', ';', ':']);

const PLACEHOLDER_REGEXP = /\{\{([^{}]*)\}\}/g;

const TRUNCATE_SUFFIX = '…';
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const CODE_POINT_MAX_LENGTH = 2;

const MASK_CHAR = '*';
const MASK_VISIBLE_COUNT = 1;

const BYTE_UNITS = Object.freeze(['B', 'KB', 'MB', 'GB', 'TB']);
const BYTES_PER_UNIT = 1024;
const BYTES_DECIMALS = 1;
const DECIMALS_MAX = 100;
const SIZE_REGEXP = new RegExp(`^(?<amount>\\d+(?:\\.\\d+)?) ?(?<unit>${BYTE_UNITS.join('|')})$`);
const BYTES_SIGNATURE = 'convertStringToBytes(value)';

// NFC takes quadratic time on a long run of combining marks, and no address is longer than this.
const EMAIL_INPUT_MAX_LENGTH = 320;
const EMAIL_DOMAIN_SEPARATOR = '@';
const MAILBOX_TAG_SEPARATOR = '+';
const DOMAIN_LABEL_SEPARATOR = '.';
const UNICODE_FORM = 'NFC';
// A label holds what a host takes, as the EHLO name is made of it, and no dot: the match is linear.
const EMAIL_DOMAIN_REGEXP = /^(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{M}\p{N}_\-]+(?:\.[\p{L}\p{M}\p{N}_\-]+)+$/v;
const NOT_ASCII_REGEXP = /\P{ASCII}+/gv;

export const PHONE_RAW_MAX_LENGTH = 32;
const PHONE_MIN_DIGITS = 7;
const PHONE_MAX_DIGITS = 15;
const PHONE_SEPARATOR_REGEXP = /[\s+().-]/g;
const DIGITS_REGEXP = /^\d+$/;
const INTERNATIONAL_PREFIX = '+';
const TRUNK_PREFIX = '0';
export const PHONE_E164_MAX_LENGTH = INTERNATIONAL_PREFIX.length + PHONE_MAX_DIGITS;

export function escapeHtml(value) {
  return toString(value).replace(HTML_ESCAPE_REGEXP, (char) => HTML_ESCAPES[char]);
}

// Not RegExp.escape(): it writes a leading letter or digit as \x.., and the pattern lands in the API docs.
// Every character escaped here is a syntax character, which the "u" flag of AJV accepts escaped.
export function escapeRegExp(value) {
  return toString(value).replace(REGEXP_SYNTAX_REGEXP, '\\$&');
}

// The backslash is the escape of LIKE while NO_BACKSLASH_ESCAPES is off, and the MariaDB driver turns that mode
// off in every session.
export function escapeLikePattern(value) {
  if (!isString(value)) {
    throw new TypeError('escapeLikePattern(value) requires a string');
  }

  return value.replace(LIKE_SYNTAX_REGEXP, '\\$&');
}

// What is left unclosed runs to the end of the input, as in a browser: a failed search is never repeated from
// the next "<", and that is what keeps the scan linear on "<script<script<script…".
function indexAfter(text, search, from) {
  const index = text.indexOf(search, from);

  return index === -1
    ? text.length
    : index + search.length;
}

// "<" opens markup only before a letter, "/", "!" or "?": in "1 < 2" it is text, as it is for a browser.
function findMarkupStart(html, from) {
  let start = html.indexOf(TAG_OPEN, from);

  while (start !== -1 && !MARKUP_LEAD_REGEXP.test(html.charAt(start + 1))) {
    start = html.indexOf(TAG_OPEN, start + 1);
  }

  return start === -1
    ? html.length
    : start;
}

// ">" inside a quoted attribute value does not close the tag, and a quote opens a value only after "=".
function findTagEnd(html, start) {
  let position = start;
  let isValueNext = false;

  while (position < html.length) {
    const char = html[position];

    if (char === TAG_CLOSE) {
      return position + 1;
    }

    if (isValueNext && ATTRIBUTE_QUOTES.includes(char)) {
      position = indexAfter(html, char, position + 1);
      isValueNext = false;
    } else {
      isValueNext = char === ATTRIBUTE_ASSIGNMENT || (isValueNext && WHITESPACE_REGEXP.test(char));
      position += 1;
    }
  }

  return html.length;
}

function readTagName(tag) {
  const [, name = ''] = TAG_NAME_REGEXP.exec(tag) ?? [];

  return name.toLowerCase();
}

function isEndTagAt(html, index, name) {
  const candidate = html.slice(index, index + END_TAG_OPEN.length + name.length + 1);

  return readTagName(candidate) === name;
}

function findRawTextEnd(html, name, from) {
  let close = html.indexOf(END_TAG_OPEN, from);

  while (close !== -1 && !isEndTagAt(html, close, name)) {
    close = html.indexOf(END_TAG_OPEN, close + END_TAG_OPEN.length);
  }

  return close === -1
    ? html.length
    : findTagEnd(html, close);
}

function readMarkup(html, start) {
  if (html.startsWith(COMMENT_OPEN, start)) {
    return { end: indexAfter(html, COMMENT_CLOSE, start + COMMENT_CLOSE_OFFSET), separator: '' };
  }

  const tagEnd = findTagEnd(html, start);
  const name = readTagName(html.slice(start, tagEnd));
  const isRawText = RAW_TEXT_TAGS.has(name) && !html.startsWith(END_TAG_OPEN, start);

  return {
    end: isRawText
      ? findRawTextEnd(html, name, tagEnd)
      : tagEnd,
    separator: INLINE_TAGS.has(name)
      ? ''
      : SPACE,
  };
}

function decodeEntities(text) {
  return text.replace(HTML_ENTITY_REGEXP, (entity) => HTML_ENTITIES[entity]);
}

function extractText(html) {
  const parts = [];
  let position = 0;
  let start = findMarkupStart(html, position);

  while (start < html.length) {
    const { end, separator } = readMarkup(html, start);

    parts.push(decodeEntities(html.slice(position, start)), separator);
    position = end;
    start = findMarkupStart(html, position);
  }

  parts.push(decodeEntities(html.slice(position)));

  return parts.join('');
}

export function stripHtml(value) {
  return extractText(toString(value))
    .replace(WHITESPACE_RUN_REGEXP, SPACE)
    .trim();
}

function isXmlChar(codePoint) {
  return XML_CHAR_RANGES.some(([min, max]) => isNumberInRange(codePoint, min, max));
}

function decodeXmlEntity(entity, name, decimal, hex) {
  if (name !== undefined) {
    return XML_ENTITIES[name];
  }

  const codePoint = decimal === undefined
    ? Number.parseInt(hex, HEX_RADIX)
    : Number.parseInt(decimal, DECIMAL_RADIX);

  return isXmlChar(codePoint)
    ? String.fromCodePoint(codePoint)
    : entity;
}

export function decodeXmlEntities(text) {
  if (!isString(text)) {
    throw new TypeError('decodeXmlEntities(text) requires a string');
  }

  return text.replace(XML_ENTITY_REGEXP, decodeXmlEntity);
}

// A grapheme boundary depends on the text before it and on one code point after it,
// so the rest of a long value is left out of the segmentation.
function cutAtGrapheme(text, length) {
  const { index } = GRAPHEME_SEGMENTER
    .segment(text.slice(0, length + CODE_POINT_MAX_LENGTH))
    .containing(length);

  return text.slice(0, index);
}

export function cutAddressTail(value, mark = '') {
  const text = toString(value);
  const start = text.search(ADDRESS_TAIL_REGEXP);

  return start === -1
    ? text
    : `${text.slice(0, start)}${mark}`;
}

function cutFoundAddress(address) {
  const start = address.search(ADDRESS_TAIL_REGEXP);

  if (start === -1) {
    return address;
  }

  const tail = address.slice(start);
  let closingAt = tail.length;

  // Walked back by hand: a pattern for the closing marks at the end tries every place in a long run of them.
  while (closingAt > 0 && CLOSING_MARKS.includes(tail[closingAt - 1])) {
    closingAt -= 1;
  }

  const [position = ''] = FRAME_POSITION_REGEXP.exec(tail.slice(0, closingAt)) ?? [];

  return `${address.slice(0, start)}${position}${tail.slice(closingAt)}`;
}

// Up to the next space: a browser leaves ( ) ' and ` raw in a query. A path without quotes is any text, so only a quoted
// one is cut.
export function cutAddressTails(value) {
  return toString(value).replace(ADDRESS_IN_TEXT_REGEXP, cutFoundAddress);
}

// The first code point, not the first unit: a letter outside the basic plane is two units of a string.
export function capitalize(value) {
  const text = toString(value);
  const [first = ''] = text;

  return `${first.toUpperCase()}${text.slice(first.length)}`;
}

export function toTrimmedText(value) {
  const text = isString(value)
    ? value.trim()
    : '';

  return text || null;
}

export function fillTemplate(template, values) {
  if (!isString(template) || !isObject(values)) {
    throw new TypeError('fillTemplate(template, values) requires a string template and an object of values');
  }

  return template.replace(PLACEHOLDER_REGEXP, (placeholder, key) => {
    if (!Object.hasOwn(values, key) || !isString(values[key])) {
      throw new TypeError(`fillTemplate(template, values) has no string value for ${placeholder}`);
    }

    return values[key];
  });
}

export function truncate(value, maxLength, suffix = TRUNCATE_SUFFIX) {
  if (!isNonNegativeInteger(maxLength)) {
    throw new RangeError('truncate(value, maxLength, suffix) requires a non-negative integer maxLength');
  }

  if (!isString(suffix)) {
    throw new TypeError('truncate(value, maxLength, suffix) requires a string suffix');
  }

  const text = toString(value);

  if (text.length <= maxLength) {
    return text.toWellFormed();
  }

  const ending = suffix.length > maxLength
    ? ''
    : suffix;
  const head = cutAtGrapheme(text, maxLength - ending.length).trimEnd();

  return `${head}${ending}`.toWellFormed();
}

export function mask(value, options = {}) {
  if (!isObject(options)) {
    throw new TypeError('mask(value, options) requires options to be a plain object');
  }

  const { start = MASK_VISIBLE_COUNT, end = MASK_VISIBLE_COUNT, char = MASK_CHAR } = options;

  if (!isNonNegativeInteger(start) || !isNonNegativeInteger(end)) {
    throw new RangeError('mask(value, options) requires start and end to be non-negative integers');
  }

  if (!isString(char) || Array.from(char).length !== 1) {
    throw new TypeError('mask(value, options) requires char to be a single character');
  }

  const symbols = Array.from(toString(value));
  const hiddenCount = symbols.length - start - end;

  if (hiddenCount <= 0) {
    return char.repeat(symbols.length);
  }

  return [
    ...symbols.slice(0, start),
    char.repeat(hiddenCount),
    ...symbols.slice(symbols.length - end),
  ].join('');
}

export function formatBytes(bytes, decimals = BYTES_DECIMALS) {
  if (!Number.isInteger(decimals) || !isNumberInRange(decimals, 0, DECIMALS_MAX)) {
    throw new RangeError(`formatBytes(bytes, decimals) requires decimals to be an integer from 0 to ${DECIMALS_MAX}`);
  }

  const size = toNumber(bytes);

  if (size === null || size < 0) {
    return null;
  }

  // Rounded first, compared second: 1048575 bytes are "1 MB", not "1024 KB".
  const values = BYTE_UNITS.map((unused, index) => Number((size / (BYTES_PER_UNIT ** index)).toFixed(decimals)));
  const lastIndex = BYTE_UNITS.length - 1;
  const unitIndex = values.findIndex((value, index) => value < BYTES_PER_UNIT || index === lastIndex);

  return `${values[unitIndex]} ${BYTE_UNITS[unitIndex]}`;
}

export function convertStringToBytes(value) {
  const match = isString(value)
    ? SIZE_REGEXP.exec(value)
    : null;

  if (!match) {
    throw new TypeError(`${BYTES_SIGNATURE} requires a non-negative number with a unit B, KB, MB, GB or TB, such as "5MB" or "1.5 GB": received ${inspect(value)}`);
  }

  const { amount, unit } = match.groups;
  const bytes = Math.floor(Number(amount) * (BYTES_PER_UNIT ** BYTE_UNITS.indexOf(unit)));

  if (!Number.isSafeInteger(bytes)) {
    throw new TypeError(`${BYTES_SIGNATURE} requires a size of at most Number.MAX_SAFE_INTEGER bytes: received ${inspect(value)}`);
  }

  return bytes;
}

// NFC goes last: lower-casing keeps canonical equivalence but not the form. "İ" becomes "i" + U+0307,
// and a mark below the letter that follows it is then out of canonical order.
function toLowerCaseForm(text) {
  return text.toLowerCase().normalize(UNICODE_FORM);
}

function pickAscii(text) {
  return text.replace(NOT_ASCII_REGEXP, '');
}

// A label typed in punycode as it reads, any other as it came: a domain may hold both.
function decodeLabels(domain, ascii, unicode) {
  const asciiLabels = ascii.split(DOMAIN_LABEL_SEPARATOR);
  const unicodeLabels = unicode.split(DOMAIN_LABEL_SEPARATOR);

  return domain
    .split(DOMAIN_LABEL_SEPARATOR)
    .map((label, index) => (label === asciiLabels[index] ? unicodeLabels[index] : label))
    .join(DOMAIN_LABEL_SEPARATOR);
}

// nodemailer mails the domain that UTS-46 reads in this one, so the reading is what is stored, one for Unicode and
// punycode. A character read as ASCII or skipped makes "ｅxample.com" pass for example.com and is refused; one read as
// other letters is not: a keyboard has no other key for the Thai U+0E33 or the Armenian U+0587.
export function normalizeEmailDomain(value) {
  const domain = toString(value);

  if (domain.length > EMAIL_INPUT_MAX_LENGTH || !EMAIL_DOMAIN_REGEXP.test(domain)) {
    return null;
  }

  // domainToASCII() of Node 26.13 leaves some letters uncomposed, "ê" before U+0323 and Hangul before a final consonant.
  const ascii = domainToASCII(domain.normalize(UNICODE_FORM));
  const unicode = domainToUnicode(ascii);
  const typed = decodeLabels(toLowerCaseForm(domain), ascii, unicode);

  // Its domainToUnicode() reads "xn---80ak" as "xn--80ak", which nodemailer mails for a local part that is not ASCII.
  if (pickAscii(typed) !== pickAscii(unicode) || domainToASCII(unicode.normalize(UNICODE_FORM)) !== ascii) {
    return null;
  }

  return EMAIL_DOMAIN_REGEXP.test(unicode)
    ? unicode
    : ascii;
}

export function normalizeEmail(value) {
  const email = toString(value).trim();

  if (email.length > EMAIL_INPUT_MAX_LENGTH) {
    return '';
  }

  const domainIndex = email.lastIndexOf(EMAIL_DOMAIN_SEPARATOR) + 1;
  const domain = email.slice(domainIndex);

  return `${toLowerCaseForm(email.slice(0, domainIndex))}${normalizeEmailDomain(domain) ?? toLowerCaseForm(domain)}`;
}

export function maskEmail(value) {
  const email = normalizeEmail(value);
  const domainIndex = email.lastIndexOf(EMAIL_DOMAIN_SEPARATOR);

  if (domainIndex <= 0) {
    return mask(email, { start: 0, end: 0 });
  }

  return `${mask(email.slice(0, domainIndex), { start: 1, end: 0 })}${email.slice(domainIndex)}`;
}

// Most providers drop the tag after "+" in the local part: "anna+news@" gets the mail of "anna@".
export function toMailbox(value) {
  const email = normalizeEmail(value);
  const tagIndex = email.indexOf(MAILBOX_TAG_SEPARATOR);
  const domainIndex = email.lastIndexOf(EMAIL_DOMAIN_SEPARATOR);

  return tagIndex > 0 && tagIndex < domainIndex
    ? `${email.slice(0, tagIndex)}${email.slice(domainIndex)}`
    : email;
}

// '' for a refused domain: domainToASCII() alone would give the domain it passes for.
export function toPunycodeEmail(value) {
  const email = normalizeEmail(value);
  const domainIndex = email.lastIndexOf(EMAIL_DOMAIN_SEPARATOR) + 1;
  const domain = normalizeEmailDomain(email.slice(domainIndex));

  return domain === null
    ? ''
    : `${email.slice(0, domainIndex)}${domainToASCII(domain)}`;
}

function readPhoneDigits(raw) {
  const digits = raw.replace(PHONE_SEPARATOR_REGEXP, '');

  return DIGITS_REGEXP.test(digits) && isNumberInRange(digits.length, PHONE_MIN_DIGITS, PHONE_MAX_DIGITS)
    ? digits
    : null;
}

// E.164 opens with its one "+" and a country code, which never begins with 0: the form providers take and the one stored.
function toInternationalPhone(raw, digits) {
  const text = raw.trim();
  const isInternational = text.startsWith(INTERNATIONAL_PREFIX)
    && text.lastIndexOf(INTERNATIONAL_PREFIX) === 0
    && !digits.startsWith(TRUNK_PREFIX);

  return isInternational
    ? `${INTERNATIONAL_PREFIX}${digits}`
    : null;
}

export function normalizePhone(value, options = {}) {
  if (!isObject(options)) {
    throw new TypeError('normalizePhone(value, options) requires options to be a plain object');
  }

  const raw = toString(value);

  if (raw.length > PHONE_RAW_MAX_LENGTH) {
    return null;
  }

  const digits = readPhoneDigits(raw);

  return digits === null || !options.isInternational
    ? digits
    : toInternationalPhone(raw, digits);
}
