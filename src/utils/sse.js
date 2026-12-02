import { isNonEmptyString, isNonNegativeInteger, isString } from '#utils/type.js';

// A line that starts with a colon is a comment the browser skips: it keeps an idle stream alive through a proxy.
export const SERVER_EVENT_COMMENT = ':\n\n';

const SIGNATURE = 'formatServerEvent({ id, event, data, retry })';

const LINE_BREAK_REGEXP = /\r\n|\r|\n/;

// A line break would end the field, and the browser drops an id that holds NUL.
const FIELD_BREAK_REGEXP = /[\r\n\0]/;

function isFieldValue(value) {
  return isString(value) && !FIELD_BREAK_REGEXP.test(value);
}

function assertEvent({
  id,
  event,
  data,
  retry,
}) {
  if (retry !== undefined && !isNonNegativeInteger(retry)) {
    throw new TypeError(`${SIGNATURE} requires retry to be a whole number of milliseconds`);
  }

  if (id !== undefined && !isFieldValue(id)) {
    throw new TypeError(`${SIGNATURE} requires id to be a text without a line break or NUL`);
  }

  if (event !== undefined && !(isNonEmptyString(event) && isFieldValue(event))) {
    throw new TypeError(`${SIGNATURE} requires event to be a non-empty text without a line break`);
  }

  // The browser dispatches no event that has no data.
  if (event !== undefined && data === undefined) {
    throw new TypeError(`${SIGNATURE} requires data beside an event`);
  }

  if (data !== undefined && !isString(data)) {
    throw new TypeError(`${SIGNATURE} requires data to be a text`);
  }

  if ([id, event, data, retry].every((value) => value === undefined)) {
    throw new TypeError(`${SIGNATURE} requires at least one field`);
  }
}

// One block of text/event-stream, ended by a blank line. Each line of data goes as a field of its own, which the browser
// joins back with a line break. A block with an id or a retry alone sets them for the stream and dispatches no event.
export function formatServerEvent({
  id,
  event,
  data,
  retry,
} = {}) {
  assertEvent({
    id,
    event,
    data,
    retry,
  });

  const lines = [
    ...(retry === undefined ? [] : [`retry: ${retry}`]),
    ...(id === undefined ? [] : [`id: ${id}`]),
    ...(event === undefined ? [] : [`event: ${event}`]),
    ...(data === undefined ? [] : data.split(LINE_BREAK_REGEXP).map((line) => `data: ${line}`)),
  ];

  return `${lines.join('\n')}\n\n`;
}
