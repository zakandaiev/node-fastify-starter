import { once } from 'node:events';
import net from 'node:net';

const SOCKET_TIMEOUT_MS = 3000;

const RESET_CODES = Object.freeze(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

const LINE_END = '\r\n';
const HEAD_END = `${LINE_END}${LINE_END}`;

// The request has to say "Connection: close" unless the server is expected to drop the connection itself. A reset may
// take the last bytes with it: a test that reads the text leaves no request bytes unread.
export function sendRawRequest(port, text, { timeoutMs = SOCKET_TIMEOUT_MS, followUp = null } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`sendRawRequest(port, text): the server kept the connection open for ${timeoutMs} ms`));
    }, timeoutMs);

    socket.once('connect', () => socket.write(text));

    // Once an answer has started: what comes in the same write as a request is read by the parser before any async hook
    // of that request has run.
    if (followUp !== null) {
      socket.once('data', () => socket.write(followUp));
    }

    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', (error) => {
      if (!RESET_CODES.includes(error.code)) {
        reject(error);
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('latin1'));
    });
  });
}

export async function openRawConnection(port, { timeoutMs = SOCKET_TIMEOUT_MS } = {}) {
  const socket = net.connect({ host: '127.0.0.1', port });

  await once(socket, 'connect');

  const received = { chunks: [], firstAt: null };
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy(new Error(`openRawConnection(port): the server kept the connection open for ${timeoutMs} ms`));
    }, timeoutMs);

    socket.on('data', (chunk) => {
      received.firstAt ??= performance.now();
      received.chunks.push(chunk);
    });
    socket.on('error', (error) => {
      if (!RESET_CODES.includes(error.code)) {
        reject(error);
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(received.chunks).toString('latin1'));
    });
  });

  function write(bytes) {
    return new Promise((resolve) => {
      socket.write(bytes, () => resolve(true));
    });
  }

  return {
    socket,
    received,
    closed,
    write,
  };
}

export function parseRawResponse(text) {
  const headEnd = text.indexOf(HEAD_END);

  if (headEnd === -1) {
    throw new Error(`parseRawResponse(text) requires the head of an answer: the server wrote ${text.length} bytes without one`);
  }

  const [statusLine, ...headerLines] = text.slice(0, headEnd).split(LINE_END);
  const headers = Object.fromEntries(headerLines.map((line) => {
    const nameEnd = line.indexOf(':');

    return [line.slice(0, nameEnd).toLowerCase(), line.slice(nameEnd + 1).trim()];
  }));

  return {
    statusLine,
    statusCode: Number(statusLine.split(' ')[1]),
    headers,
    body: text.slice(headEnd + HEAD_END.length),
  };
}
