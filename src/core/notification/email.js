import { getContext } from '#core/context/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { escapeHtml } from '#utils/string.js';
import {
  isArray,
  isNonEmptyString,
  isString,
  toString,
} from '#utils/type.js';
import { isSafeRedirectPath, isWebUrl } from '#utils/validate.js';
import { inspect } from 'node:util';

export const EMAIL_BLOCK = Object.freeze({
  PARAGRAPH: 'paragraph',
  FACTS: 'facts',
  BUTTON: 'button',
  CODE: 'code',
});

const MAX_WIDTH = 600;
const FONT = 'Arial,Helvetica,sans-serif';
const CODE_FONT = '\'Courier New\',Courier,monospace';

const COLOR = Object.freeze({
  PAGE: '#F1F3F6',
  CARD: '#FFFFFF',
  TEXT: '#1F2937',
  MUTED: '#6B7280',
  RULE: '#E5E7EB',
  ACCENT: '#2563EB',
  ON_ACCENT: '#FFFFFF',
});

const STYLE = Object.freeze({
  BODY: `margin:0;padding:0;background:${COLOR.PAGE}`,
  PAGE: `background:${COLOR.PAGE}`,
  OUTER: 'padding:24px',
  CARD: `width:100%;max-width:${MAX_WIDTH}px;background:${COLOR.CARD};border-radius:12px`,
  HEAD: `padding:24px 32px 0;font:700 18px/24px ${FONT};color:${COLOR.TEXT}`,
  CONTENT: 'padding:16px 32px 8px',
  TITLE: `margin:0 0 16px;font:700 22px/30px ${FONT};color:${COLOR.TEXT}`,
  RULE_CELL: 'padding:0 32px',
  RULE: `border-top:1px solid ${COLOR.RULE};font-size:0;line-height:0`,
  FOOT: `padding:16px 32px 24px;font:400 13px/20px ${FONT};color:${COLOR.MUTED}`,
  PARAGRAPH: `margin:0 0 16px;font:400 15px/22px ${FONT};color:${COLOR.TEXT}`,
  FACTS: 'margin:0 0 16px;border-collapse:collapse',
  FACT_LABEL: `padding:4px 16px 4px 0;font:400 14px/20px ${FONT};color:${COLOR.MUTED};vertical-align:top;white-space:nowrap`,
  FACT_VALUE: `padding:4px 0;font:700 14px/20px ${FONT};color:${COLOR.TEXT};vertical-align:top;word-break:break-word`,
  BUTTON: 'margin:8px 0 16px',
  BUTTON_CELL: `border-radius:8px;background:${COLOR.ACCENT}`,
  BUTTON_LINK: `display:inline-block;padding:12px 24px;font:700 15px/20px ${FONT};color:${COLOR.ON_ACCENT};text-decoration:none;border-radius:8px`,
  CODE: `margin:0 0 16px;font:700 32px/40px ${CODE_FONT};letter-spacing:6px;color:${COLOR.TEXT}`,
});

const CLASS = Object.freeze({
  OUTER: 'email-outer',
  SECTION: 'email-section',
  BUTTON: 'email-button',
  BUTTON_LINK: 'email-button-link',
});

// Outlook for Windows lays out with Word: no flex, grid or position, so the layout is nested tables styled inline. A media
// query lives in <head> only and needs !important over an inline style. "light" keeps Apple Mail and Outlook for macOS
// from darkening the email on their own.
const HEAD_STYLE = [
  ':root{color-scheme:light;supported-color-schemes:light}',
  `@media only screen and (max-width:${MAX_WIDTH}px){`,
  `.${CLASS.OUTER}{padding:12px 8px !important}`,
  `.${CLASS.SECTION}{padding-left:20px !important;padding-right:20px !important}`,
  `.${CLASS.BUTTON}{width:100% !important}`,
  `.${CLASS.BUTTON_LINK}{display:block !important}`,
  '}',
].join('');

const TABLE = 'role="presentation" border="0" cellpadding="0" cellspacing="0"';

const FOOTERS = Object.freeze({
  [LOCALE.EN]: (host) => `This is an automatic email from ${host}, there is no need to reply to it.`,
  [LOCALE.UK]: (host) => `Це автоматичний лист від ${host}, відповідати на нього не потрібно.`,
});

const LINE_BREAK = '\n';
const TEXT_SEPARATOR = '\n\n';
const SIGNATURE_DELIMITER = '-- ';

function readFooter(locale) {
  const { app } = getContext().config;

  return FOOTERS[resolveLocale(locale)](app.host);
}

function isShown(value) {
  return value !== null && value !== undefined && toString(value) !== '';
}

// A fact without a value is left out: a payload written before its field existed lacks it.
function readFacts(rows) {
  if (!isArray(rows)) {
    throw new TypeError('renderEmailFacts(rows) requires an array of { label, value }');
  }

  return rows.filter((row) => isShown(row?.value));
}

export function toSiteUrl(path) {
  if (!isSafeRedirectPath(path)) {
    throw new TypeError(`toSiteUrl(path) requires a path of the site, such as "/settings/sessions": received ${inspect(path)}`);
  }

  return `${getContext().config.app.url}${path}`;
}

export function renderEmailParagraph(text) {
  return `<p style="${STYLE.PARAGRAPH}">${escapeHtml(text)}</p>`;
}

// The colour goes to bgcolor and to the link itself: Outlook drops a background of the style and paints a link its own.
export function renderEmailButton(label, url) {
  if (!isWebUrl(url)) {
    throw new TypeError(`renderEmailButton(label, url) requires an absolute http or https URL, such as one of toSiteUrl(path): received ${inspect(url)}`);
  }

  return [
    `<table ${TABLE} class="${CLASS.BUTTON}" style="${STYLE.BUTTON}"><tr>`,
    `<td align="center" bgcolor="${COLOR.ACCENT}" style="${STYLE.BUTTON_CELL}">`,
    `<a class="${CLASS.BUTTON_LINK}" href="${escapeHtml(url)}" target="_blank" style="${STYLE.BUTTON_LINK}">${escapeHtml(label)}</a>`,
    '</td></tr></table>',
  ].join('');
}

// The spacing of the digits is a style, never a space: the code is copied and typed as one string.
export function renderEmailCode(code) {
  if (!isNonEmptyString(code)) {
    throw new TypeError(`renderEmailCode(code) requires the code as a non-empty string: received ${inspect(code)}`);
  }

  return `<p style="${STYLE.CODE}">${escapeHtml(code)}</p>`;
}

export function renderEmailFacts(rows) {
  const facts = readFacts(rows);

  if (facts.length === 0) {
    return '';
  }

  const lines = facts.map(({ label, value }) => [
    '<tr>',
    `<td style="${STYLE.FACT_LABEL}">${escapeHtml(label)}</td>`,
    `<td style="${STYLE.FACT_VALUE}">${escapeHtml(value)}</td>`,
    '</tr>',
  ].join(''));

  return `<table ${TABLE} width="100%" style="${STYLE.FACTS}">${lines.join('')}</table>`;
}

function renderTextFacts(rows) {
  return readFacts(rows)
    .map(({ label, value }) => `${toString(label)}: ${toString(value)}`)
    .join(LINE_BREAK);
}

export function wrapEmailHtml(title, bodyHtml, { locale } = {}) {
  if (!isString(bodyHtml)) {
    throw new TypeError('wrapEmailHtml(title, bodyHtml, options) requires bodyHtml to be a string of HTML');
  }

  const { app } = getContext().config;
  const heading = escapeHtml(title);

  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeHtml(resolveLocale(locale))}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting">',
    '<meta name="color-scheme" content="light">',
    '<meta name="supported-color-schemes" content="light">',
    `<title>${heading}</title>`,
    `<style>${HEAD_STYLE}</style>`,
    '</head>',
    `<body style="${STYLE.BODY}">`,
    `<table ${TABLE} width="100%" style="${STYLE.PAGE}"><tr><td class="${CLASS.OUTER}" align="center" style="${STYLE.OUTER}">`,
    `<!--[if mso]><table ${TABLE} width="${MAX_WIDTH}" align="center"><tr><td><![endif]-->`,
    `<table ${TABLE} width="100%" style="${STYLE.CARD}">`,
    `<tr><td class="${CLASS.SECTION}" style="${STYLE.HEAD}">${escapeHtml(app.nameFormatted)}</td></tr>`,
    `<tr><td class="${CLASS.SECTION}" style="${STYLE.CONTENT}"><h1 style="${STYLE.TITLE}">${heading}</h1>${bodyHtml}</td></tr>`,
    `<tr><td class="${CLASS.SECTION}" style="${STYLE.RULE_CELL}"><div style="${STYLE.RULE}">&nbsp;</div></td></tr>`,
    `<tr><td class="${CLASS.SECTION}" style="${STYLE.FOOT}">${escapeHtml(readFooter(locale))}</td></tr>`,
    '</table>',
    '<!--[if mso]></td></tr></table><![endif]-->',
    '</td></tr></table>',
    '</body>',
    '</html>',
  ].join(LINE_BREAK);
}

export function wrapEmailText(title, bodyText, { locale } = {}) {
  return [toString(title), toString(bodyText), `${SIGNATURE_DELIMITER}${LINE_BREAK}${readFooter(locale)}`]
    .filter(Boolean)
    .join(TEXT_SEPARATOR);
}

const BLOCK_RENDERERS = Object.freeze({
  [EMAIL_BLOCK.PARAGRAPH]: Object.freeze({
    toHtml: ({ text }) => renderEmailParagraph(text),
    toText: ({ text }) => toString(text),
  }),
  [EMAIL_BLOCK.FACTS]: Object.freeze({
    toHtml: ({ rows }) => renderEmailFacts(rows),
    toText: ({ rows }) => renderTextFacts(rows),
  }),
  [EMAIL_BLOCK.BUTTON]: Object.freeze({
    toHtml: ({ label, url }) => renderEmailButton(label, url),
    toText: ({ label, url }) => `${toString(label)}: ${url}`,
  }),
  [EMAIL_BLOCK.CODE]: Object.freeze({
    toHtml: ({ code }) => renderEmailCode(code),
    toText: ({ code }) => toString(code),
  }),
});

function readRenderer(block) {
  const type = block?.type;

  if (!isString(type) || !Object.hasOwn(BLOCK_RENDERERS, type)) {
    throw new TypeError(`composeEmail(title, blocks, options) requires every block to have a type of EMAIL_BLOCK: received ${inspect(block)}`);
  }

  return BLOCK_RENDERERS[type];
}

// Both parts come from the same blocks, so they cannot drift apart: the plain text is written for a reader, not stripped
// from the HTML, and a button reads "label: url" there.
export function composeEmail(title, blocks, { locale } = {}) {
  if (!isArray(blocks)) {
    throw new TypeError('composeEmail(title, blocks, options) requires an array of blocks');
  }

  const renderers = blocks.map(readRenderer);
  const html = blocks.map((block, index) => renderers[index].toHtml(block)).join('');
  const text = blocks
    .map((block, index) => renderers[index].toText(block))
    .filter(Boolean)
    .join(TEXT_SEPARATOR);

  return {
    subject: toString(title),
    text: wrapEmailText(title, text, { locale }),
    html: wrapEmailHtml(title, html, { locale }),
  };
}
