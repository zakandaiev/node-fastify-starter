import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

const LOOPBACK = '127.0.0.1';
const CRLF = '\r\n';
const SERVER_NAME = 'smtp.test';
const ARGUMENT_SEPARATOR = ' ';
const DATA_END = '.';
const DOT_STUFFING = '..';
const PLAIN_MECHANISM = 'PLAIN';
const NUL = String.fromCharCode(0);
const BASE64 = 'base64';
const LATIN1 = 'latin1';

const HEADER_END = `${CRLF}${CRLF}`;
const FOLDED_LINE_REGEXP = /\r\n[ \t]+/g;
const ADDRESS_REGEXP = /<([^>]*)>/;
const POSITIVE_REPLY_REGEXP = /^[23]/;
const TLS_READY_REGEXP = /^220[ -]/;

// The steps a test may answer by a rule of its own: a command by its verb, and MESSAGE for the end of the data.
export const SMTP_STEP = Object.freeze({
  EHLO: 'EHLO',
  HELO: 'HELO',
  STARTTLS: 'STARTTLS',
  AUTH: 'AUTH',
  MAIL: 'MAIL',
  RCPT: 'RCPT',
  DATA: 'DATA',
  MESSAGE: 'MESSAGE',
});

const VERB = Object.freeze({
  ...SMTP_STEP,
  RSET: 'RSET',
  NOOP: 'NOOP',
  QUIT: 'QUIT',
});

const REPLY = Object.freeze({
  GREETING: `220 ${SERVER_NAME} ESMTP ready`,
  HELO: `250 ${SERVER_NAME}`,
  STARTTLS: '220 2.0.0 Ready to start TLS',
  AUTH_CONTINUE: '334 ',
  AUTH: '235 2.7.0 Authentication successful',
  MAIL: '250 2.1.0 Ok',
  RCPT: '250 2.1.5 Ok',
  DATA: '354 End data with <CR><LF>.<CR><LF>',
  MESSAGE: '250 2.0.0 Ok: queued',
  OK: '250 2.0.0 Ok',
  QUIT: '221 2.0.0 Bye',
  UNKNOWN: '502 5.5.2 Error: command not recognized',
});

const MODE = Object.freeze({
  COMMAND: 'command',
  AUTH: 'auth',
  DATA: 'data',
});

function isPositive(reply) {
  return POSITIVE_REPLY_REGEXP.test(reply);
}

function readAddress(argument) {
  return ADDRESS_REGEXP.exec(argument)?.[1] ?? null;
}

function readLogin(encoded) {
  const [, user = null, password = null] = Buffer.from(encoded, BASE64).toString('utf8').split(NUL);

  return { user, password };
}

function splitCommand(line) {
  const index = line.indexOf(ARGUMENT_SEPARATOR);

  return index === -1
    ? { verb: line.toUpperCase(), argument: '' }
    : { verb: line.slice(0, index).toUpperCase(), argument: line.slice(index + 1) };
}

function track(server, socket) {
  server.sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => server.sockets.delete(socket));
}

function write(session, reply) {
  session.socket.write(`${reply}${CRLF}`);
}

// A rule of the test is a reply line, or a function of the argument and the session that gives one, or null for
// the default.
function readRule(session, step, argument, fallback) {
  const rule = session.server.replies[step];
  const reply = typeof rule === 'function'
    ? rule(argument, session)
    : rule;

  return reply ?? fallback;
}

function answer(session, step, argument, fallback) {
  const reply = readRule(session, step, argument, fallback);

  write(session, reply);

  return reply;
}

function readCapabilities(session) {
  const { server } = session;
  const capabilities = [
    SERVER_NAME,
    ...(server.isStartTlsOffered && !session.isSecure ? [VERB.STARTTLS] : []),
    ...(server.isAuthOffered ? [`${VERB.AUTH} ${PLAIN_MECHANISM}`] : []),
  ];
  const lastIndex = capabilities.length - 1;

  return capabilities
    .map((capability, index) => `250${index === lastIndex ? ' ' : '-'}${capability}`)
    .join(CRLF);
}

function finishLogin(session, encoded) {
  session.mode = MODE.COMMAND;
  session.server.logins.push({ ...readLogin(encoded), isSecure: session.isSecure });
  answer(session, SMTP_STEP.AUTH, encoded, REPLY.AUTH);
}

function startLogin(session, argument) {
  const [mechanism = '', encoded = ''] = argument.split(ARGUMENT_SEPARATOR);

  if (!session.server.isAuthOffered || mechanism.toUpperCase() !== PLAIN_MECHANISM) {
    write(session, REPLY.UNKNOWN);
  } else if (encoded) {
    finishLogin(session, encoded);
  } else {
    session.mode = MODE.AUTH;
    write(session, REPLY.AUTH_CONTINUE);
  }
}

// Recorded before the reply goes: a client that has it finds the message there.
function finishMessage(session) {
  const lines = session.lines.splice(0);
  const reply = readRule(session, SMTP_STEP.MESSAGE, '', REPLY.MESSAGE);

  session.mode = MODE.COMMAND;

  if (isPositive(reply)) {
    session.server.messages.push({ from: session.from, to: session.to, data: lines.join(CRLF) });
  }

  write(session, reply);
}

function readDataLine(session, line) {
  if (line === DATA_END) {
    finishMessage(session);
  } else {
    session.lines.push(line.startsWith(DOT_STUFFING) ? line.slice(1) : line);
  }
}

// Whatever comes after the reply is the handshake of TLS: the plain reading of the socket stops, a TLS socket takes over.
function startTls(session, argument) {
  const { server, socket } = session;

  if (!server.isStartTlsOffered || session.isSecure) {
    write(session, REPLY.UNKNOWN);

    return false;
  }

  if (!TLS_READY_REGEXP.test(answer(session, SMTP_STEP.STARTTLS, argument, REPLY.STARTTLS))) {
    return false;
  }

  socket.removeAllListeners('data');
  serve(server, new tls.TLSSocket(socket, { isServer: true, ...server.certificate }), { isSecure: true, isGreeted: true });

  return true;
}

const HANDLERS = Object.freeze({
  [VERB.EHLO]: (session, argument) => answer(session, SMTP_STEP.EHLO, argument, readCapabilities(session)),
  [VERB.HELO]: (session, argument) => answer(session, SMTP_STEP.HELO, argument, REPLY.HELO),
  [VERB.STARTTLS]: startTls,
  [VERB.AUTH]: startLogin,
  [VERB.MAIL]: (session, argument) => {
    session.from = readAddress(argument);
    session.to = [];
    answer(session, SMTP_STEP.MAIL, argument, REPLY.MAIL);
  },
  [VERB.RCPT]: (session, argument) => {
    if (isPositive(answer(session, SMTP_STEP.RCPT, argument, REPLY.RCPT))) {
      session.to.push(readAddress(argument));
    }
  },
  [VERB.DATA]: (session, argument) => {
    if (isPositive(answer(session, SMTP_STEP.DATA, argument, REPLY.DATA))) {
      session.mode = MODE.DATA;
    }
  },
  [VERB.RSET]: (session) => {
    session.from = null;
    session.to = [];
    write(session, REPLY.OK);
  },
  [VERB.NOOP]: (session) => write(session, REPLY.OK),
  [VERB.QUIT]: (session) => {
    write(session, REPLY.QUIT);
    session.socket.end();
  },
});

// True once the socket is handed over to TLS.
function readLine(session, line) {
  if (session.mode === MODE.DATA) {
    readDataLine(session, line);

    return false;
  }

  if (session.mode === MODE.AUTH) {
    finishLogin(session, line);

    return false;
  }

  const { verb, argument } = splitCommand(line);

  session.server.commands.push({ verb, argument, isSecure: session.isSecure });

  if (!Object.hasOwn(HANDLERS, verb)) {
    write(session, REPLY.UNKNOWN);

    return false;
  }

  return HANDLERS[verb](session, argument) === true;
}

// What is left in the buffer after STARTTLS is no command of the session.
function readBuffer(session) {
  const index = session.buffer.indexOf(CRLF);

  if (index === -1) {
    return false;
  }

  const line = session.buffer.slice(0, index);

  session.buffer = session.buffer.slice(index + CRLF.length);

  return readLine(session, line) || readBuffer(session);
}

function serve(server, socket, { isSecure, isGreeted = false }) {
  const session = {
    server,
    socket,
    isSecure,
    mode: MODE.COMMAND,
    buffer: '',
    from: null,
    to: [],
    lines: [],
  };

  if (isSecure) {
    track(server, socket);
  }

  socket.on('data', (chunk) => {
    session.buffer += chunk.toString(LATIN1);
    readBuffer(session);
  });

  if (!isGreeted) {
    write(session, REPLY.GREETING);
  }
}

// An SMTP server on the loopback that answers each command by the rule the test gives for its step, or as a server that
// takes every message, and records the commands, the logins and the messages it took. "certificate" is { key, cert }
// of createCertificate(): offered through STARTTLS, or spoken from the first byte with isImplicitTls, as on port 465.
// isAuthOffered offers AUTH PLAIN. A message is { from, to, data }, its data the text as it came, unstuffed.
export async function createSmtpServer(t, {
  certificate = null,
  isImplicitTls = false,
  isAuthOffered = false,
  replies = {},
} = {}) {
  const server = {
    certificate,
    isStartTlsOffered: certificate !== null && !isImplicitTls,
    isAuthOffered,
    replies,
    sockets: new Set(),
    commands: [],
    logins: [],
    messages: [],
  };
  const listener = isImplicitTls
    ? tls.createServer(certificate, (socket) => serve(server, socket, { isSecure: true }))
    : net.createServer((socket) => serve(server, socket, { isSecure: false }));

  listener.on('connection', (socket) => track(server, socket));
  t.after(() => {
    server.sockets.forEach((socket) => socket.destroy());
    listener.close();
  });

  listener.listen(0, LOOPBACK);
  await once(listener, 'listening');

  return {
    host: LOOPBACK,
    port: listener.address().port,
    commands: server.commands,
    logins: server.logins,
    messages: server.messages,
  };
}

// The value of a header of a message as it came, its folded lines joined, or null without one.
export function readMessageHeader(data, name) {
  const head = data.slice(0, data.indexOf(HEADER_END)).replace(FOLDED_LINE_REGEXP, ARGUMENT_SEPARATOR);
  const prefix = `${name.toLowerCase()}:`;
  const line = head.split(CRLF).find((item) => item.toLowerCase().startsWith(prefix));

  return line === undefined
    ? null
    : line.slice(prefix.length).trim();
}
