import { waitFor } from '#root/tests/helper/async.js';
import { isFunction } from '#utils/type.js';

const BLOCK_END_REGEXP = /\r\n\r\n|\r\r|\n\n/;
const LINE_REGEXP = /\r\n|\r|\n/;
const FIELD_SEPARATOR = ':';
const DATA_JOINER = '\n';

function readField(line) {
  const index = line.indexOf(FIELD_SEPARATOR);

  if (index === -1) {
    return [line, ''];
  }

  const value = line.slice(index + 1);

  return [line.slice(0, index), value.startsWith(' ') ? value.slice(1) : value];
}

// One block as a browser reads it: its comments apart, data lines joined by a line break, the last id, event and retry.
function parseBlock(block) {
  const parsed = { comments: [] };
  const data = [];

  block.split(LINE_REGEXP).forEach((line) => {
    const [name, value] = readField(line);

    if (line.startsWith(FIELD_SEPARATOR)) {
      parsed.comments.push(line.slice(1));
    } else if (name === 'data') {
      data.push(value);
    } else if (['id', 'event', 'retry'].includes(name)) {
      parsed[name] = value;
    }
  });

  return data.length
    ? { ...parsed, data: data.join(DATA_JOINER) }
    : parsed;
}

// The blocks a text holds whole, and the rest that waits for its end.
export function parseServerEvents(text) {
  const parts = text.split(BLOCK_END_REGEXP);
  const rest = parts.pop();

  return { blocks: parts.map((part) => parseBlock(part)), rest };
}

function append(reader, chunk) {
  reader.text += chunk;

  const { blocks, rest } = parseServerEvents(`${reader.pending}${chunk}`);

  reader.pending = rest;
  reader.blocks.push(...blocks);

  return true;
}

// The events a block dispatches in a browser: a block without data dispatches none.
function listEvents(reader) {
  return reader.blocks.filter((block) => block.data !== undefined);
}

function readWeb(reader, body) {
  const source = body.getReader();
  const decoder = new TextDecoder();

  async function next() {
    const { value, done } = await source.read();

    if (done) {
      return true;
    }

    append(reader, decoder.decode(value, { stream: true }));

    return next();
  }

  return next();
}

function readNode(reader, body) {
  const { promise, resolve } = Promise.withResolvers();

  body.setEncoding('utf8');
  body.on('data', (chunk) => append(reader, chunk));
  body.on('end', () => resolve(true));
  body.on('close', () => resolve(true));
  body.on('error', () => resolve(false));

  return promise;
}

// A stream of server-sent events read as it comes, from the body of fetch() or from a Node stream of inject(): what
// has come so far, and a wait for what has to.
export function readEventStream(body) {
  const reader = {
    text: '',
    pending: '',
    blocks: [],
    isEnded: false,
  };
  const reading = isFunction(body.getReader)
    ? readWeb(reader, body)
    : readNode(reader, body);

  async function settle() {
    try {
      await reading;
    } catch {
      // A reader aborted by its test ends here: what came before it stays.
    }

    reader.isEnded = true;

    return reader;
  }

  const ended = settle();

  return Object.assign(reader, {
    ended,
    events: () => listEvents(reader),
    waitForEvent: (predicate, what) => waitFor(() => listEvents(reader).find(predicate), what),
    waitForEnd: (what = 'the end of the stream') => waitFor(() => reader.isEnded, what),
  });
}
