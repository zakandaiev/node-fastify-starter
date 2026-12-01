import { toSiteUrl } from '#core/notification/link.js';
import { escapeHtml } from '#utils/string.js';
import { isArray, isBlankString, isString } from '#utils/type.js';

const SIGNATURE = 'composeTelegram(title, paragraphs, { url })';

const PARAGRAPH_SEPARATOR = '\n\n';
const HOST_LABEL_SEPARATOR = '.';

function isText(value) {
  return isString(value) && !isBlankString(value);
}

function isParagraph(value) {
  return value === null || value === undefined || isString(value);
}

// Telegram refuses a link to a host without a dot, such as localhost.
function isLinkable(url) {
  return new URL(url).hostname.includes(HOST_LABEL_SEPARATOR);
}

function renderTitle(title, path) {
  const heading = escapeHtml(title);
  const url = path === null
    ? null
    : toSiteUrl(path);

  return url !== null && isLinkable(url)
    ? `<b><a href="${escapeHtml(url)}">${heading}</a></b>`
    : `<b>${heading}</b>`;
}

// A paragraph that is blank or none is left out: a payload written before its field existed lacks it.
export function composeTelegram(title, paragraphs, { url = null } = {}) {
  if (!isText(title) || !isArray(paragraphs) || !paragraphs.every((paragraph) => isParagraph(paragraph))) {
    throw new TypeError(`${SIGNATURE} requires a title that is not blank and a list of paragraphs, each a string, null or undefined`);
  }

  const body = paragraphs
    .filter((paragraph) => isText(paragraph))
    .map((paragraph) => escapeHtml(paragraph));

  return { text: [renderTitle(title, url), ...body].join(PARAGRAPH_SEPARATOR) };
}
