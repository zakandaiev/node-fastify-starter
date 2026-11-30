import { findDbError } from '#core/db/error.js';
import { isString } from '#utils/type.js';

const ARG_ERROR_PREFIX = 'ERR_PARSE_ARGS';
const LINE_BREAK = '\n';
const LINE_BREAKS_REGEXP = /\s*\n\s*/g;
const UNREADABLE_TEXT = 'unreadable';

function readText(error) {
  const dbError = findDbError(error);

  if (dbError) {
    return dbError.message;
  }

  return isString(error?.message)
    ? error.message
    : String(error);
}

// For a script that prints a failure in one line: the words of the database behind a 503 a request would be answered
// with; of an error of the arguments, which Node writes in several, the first; of any other the whole, since the server
// and the lexer quote a piece of a file with its line breaks. Anything can be thrown, a getter that throws among it.
export function describeError(error) {
  try {
    const text = readText(error);

    return String(error?.code).startsWith(ARG_ERROR_PREFIX)
      ? text.split(LINE_BREAK)[0]
      : text.replaceAll(LINE_BREAKS_REGEXP, ' ').trim();
  } catch {
    return UNREADABLE_TEXT;
  }
}
