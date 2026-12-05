import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';

const LOOPBACK = '127.0.0.1';
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';
const JSON_MEDIA_TYPE = 'application/json';

// Never a real account: the providers of the tests point at the receiver below. The SID and the token have the formats
// the env schema takes.
export const TWILIO_TEST_ENV = Object.freeze({
  APP_SMS_TWILIO_ACCOUNT_SID: `AC${'0123456789abcdef'.repeat(2)}`,
  APP_SMS_TWILIO_AUTH_TOKEN: 'fedcba9876543210'.repeat(2),
  APP_SMS_TWILIO_FROM: '+15005550006',
});

export const KYIVSTAR_TEST_ENV = Object.freeze({
  APP_SMS_KYIVSTAR_CLIENT_ID: 'test-client-id',
  APP_SMS_KYIVSTAR_CLIENT_SECRET: 'test-client-secret',
  APP_SMS_KYIVSTAR_FROM: 'TestSender',
});

export const SMS_TEST_ENV = Object.freeze({ ...TWILIO_TEST_ENV, ...KYIVSTAR_TEST_ENV });

// The paths the receiver answers, as the providers build them from the addresses below.
export const SMS_PATH = Object.freeze({
  TWILIO_MESSAGES: `/twilio/Accounts/${TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID}/Messages.json`,
  KYIVSTAR_TOKEN: '/kyivstar/idp/oauth2/token',
  KYIVSTAR_SMS: '/kyivstar/rest/v1/sms',
});

const PROVIDER_URLS = Object.freeze({
  [NOTIFICATION_PROVIDER.TWILIO]: (url) => ({ apiUrl: `${url}/twilio` }),
  [NOTIFICATION_PROVIDER.KYIVSTAR]: (url) => ({ tokenUrl: `${url}${SMS_PATH.KYIVSTAR_TOKEN}`, apiUrl: `${url}/kyivstar/rest/v1` }),
});

const TWILIO_SID_HEX = '0123456789abcdef0123456789abcdef';
const KYIVSTAR_TOKEN_LIFE_SECONDS = 28799;

function readBody(text, contentType = '') {
  if (contentType.startsWith(FORM_MEDIA_TYPE)) {
    return Object.fromEntries(new URLSearchParams(text));
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// What the receiver answers when a test does not: each provider takes the message, the gateway gives its token.
export function answerSmsByDefault(request) {
  if (request.path === SMS_PATH.TWILIO_MESSAGES) {
    return { status: 201, body: { sid: `SM${TWILIO_SID_HEX}`, status: 'queued', error_code: null } };
  }

  if (request.path === SMS_PATH.KYIVSTAR_TOKEN) {
    return { status: 200, body: { access_token: 'test-access-token', expires_in: KYIVSTAR_TOKEN_LIFE_SECONDS } };
  }

  if (request.path === SMS_PATH.KYIVSTAR_SMS) {
    return { status: 200, body: { reqId: 'test-request', msgId: '20200000-0000-0000-0000-000000000001', reservedSmsSegments: 1 } };
  }

  return { status: 404, body: { message: 'unknown path' } };
}

function writeAnswer(response, answer) {
  if (answer.isHanging) {
    return false;
  }

  const headers = { ...answer.headers };
  const body = answer.body === undefined
    ? ''
    : JSON.stringify(answer.body);

  if (answer.body !== undefined) {
    headers['content-type'] = JSON_MEDIA_TYPE;
  }

  response.writeHead(answer.status, headers);
  response.end(body);

  return true;
}

function recordRequests(requests, respond) {
  function handleRequest(request, response) {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    // respond may give a promise of its answer: a test holds the answer back until it has done what has to come first,
    // such as a lock on the row the send is for.
    request.on('end', async () => {
      const bytes = Buffer.concat(chunks);
      const text = bytes.toString('utf8');
      const received = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        bytes,
        text,
        body: readBody(text, request.headers['content-type']),
      };

      requests.push(received);
      writeAnswer(response, (await respond(received)) ?? answerSmsByDefault(received));
    });
  }

  return handleRequest;
}

// The sms section of a config whose providers of the env point at the receiver: createTestConfig() merges it over the
// notification section of the tests.
export function readSmsSection(receiver, { env = SMS_TEST_ENV, ...sms } = {}) {
  const base = createTestConfig({ env }).notification.sms;
  const providers = Object.fromEntries(Object.entries(base.providers).map(([id, settings]) => [
    id,
    settings === null
      ? null
      : { ...settings, ...PROVIDER_URLS[id](receiver.url) },
  ]));

  return { ...base, providers, ...sms };
}

// A local receiver of every SMS provider, so that no test sends anything for real.
export async function createSmsReceiver(t, respond = answerSmsByDefault) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer(recordRequests(requests, respond));

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });

  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  const url = `http://${LOOPBACK}:${server.address().port}`;

  return {
    url,
    requests,
    findRequests: (path) => requests.filter((request) => request.path === path),
  };
}

// The signature Twilio puts on a request, as its documentation describes it: base64 of HMAC-SHA1 with the auth token
// over the address and every parameter, sorted by name, name and value one after another. Written here apart from the
// code under test.
export function signTwilioRequest(url, params, authToken = TWILIO_TEST_ENV.APP_SMS_TWILIO_AUTH_TOKEN) {
  const data = Object.keys(params)
    .toSorted()
    .reduce((text, name) => `${text}${name}${params[name]}`, url);

  return createHmac('sha1', authToken).update(data).digest('base64');
}
