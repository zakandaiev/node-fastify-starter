import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { waitFor } from '#root/tests/helper/async.js';
import { scanKeys, toScanPattern } from '#root/tests/helper/redis.js';
import { once } from 'node:events';
import http from 'node:http';

const LOOPBACK = '127.0.0.1';
const TELEGRAM_PATH_PREFIX = '/bot';
const WEBHOOK_PATH = '/hook/webhook-secret';
const SLACK_PATH = '/hook/slack-secret';
const DISCORD_PATH = '/hook/discord-secret';

export const TELEGRAM_TEST_ENV = Object.freeze({
  APP_ALERT_TELEGRAM_BOT_TOKEN: '123456789:test-token_for-the-receiver',
  APP_ALERT_TELEGRAM_CHAT_ID: '-1001234567890',
});

export function failureOf(service) {
  return { title: `${service} is down`, dedupeKey: `upstream:${service}:network` };
}

export function warningOf(service) {
  return { title: `${service} is slow`, dedupeKey: `upstream:${service}:slow`, throttleClass: THROTTLE_CLASS.WARNING };
}

export function sumSuppressed(bodies, throttleClass) {
  return bodies
    .filter((body) => body.throttleClass === throttleClass)
    .reduce((total, body) => total + body.suppressedCount, 0);
}

function readBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The shortest window still holds back an alert of its class sent within a millisecond or two of the one before: a test
// that sends such alerts in a row awaits waitForWindowsEnd() between them.
export const NO_THROTTLE = '0.001s';

// A slot ends on the clock of the Redis server, which can step back by seconds (a server in WSL does): the test waits
// for the server to drop the slots, not for the length of the window on the clock of this process.
export function waitForWindowsEnd(admin, keyPrefix) {
  return waitFor(
    async () => (await scanKeys(admin, toScanPattern(`${keyPrefix}alert:throttle:`))).length === 0,
    'the slots of the throttle windows to end',
  );
}

export const ACCEPTED = Object.freeze({ status: 204 });

export function accept() {
  return ACCEPTED;
}

export function answerByDefault(request) {
  return request.path.startsWith(TELEGRAM_PATH_PREFIX)
    ? { status: 200, body: { ok: true, result: { message_id: 1 } } }
    : ACCEPTED;
}

export function readBlock(message, name) {
  return message.blocks.find((block) => block.name === name)?.value;
}

export function readTitles(receiver) {
  return receiver.requests.map((request) => request.body.title);
}

export function readUrls(receiver) {
  return receiver.requests.map((request) => readBlock(request.body, 'Url'));
}

export function answerOn(numbers, answer) {
  const received = { count: 0 };

  function respond(request) {
    received.count += 1;

    return numbers.includes(received.count)
      ? answer
      : answerByDefault(request);
  }

  return respond;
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
    headers['content-type'] = 'application/json';
  }

  response.writeHead(answer.status, headers);
  response.end(body);

  return true;
}

function recordRequests(requests, respond) {
  function handleRequest(request, response) {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const received = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: readBody(Buffer.concat(chunks).toString('utf8')),
      };

      requests.push(received);
      writeAnswer(response, (await respond(received)) ?? answerByDefault(received));
    });
  }

  return handleRequest;
}

function describeReceiver(url, requests) {
  return {
    url,
    requests,
    env: Object.freeze({
      telegram: TELEGRAM_TEST_ENV,
      webhook: Object.freeze({ APP_ALERT_WEBHOOK_URL: `${url}${WEBHOOK_PATH}` }),
      slack: Object.freeze({ APP_ALERT_SLACK_URL: `${url}${SLACK_PATH}` }),
      discord: Object.freeze({ APP_ALERT_DISCORD_URL: `${url}${DISCORD_PATH}` }),
    }),
    config: Object.freeze({ alert: { telegramApiUrl: url } }),
    paths: Object.freeze({
      telegram: `${TELEGRAM_PATH_PREFIX}${TELEGRAM_TEST_ENV.APP_ALERT_TELEGRAM_BOT_TOKEN}/sendMessage`,
      webhook: WEBHOOK_PATH,
      slack: SLACK_PATH,
      discord: DISCORD_PATH,
    }),
    findRequests: (path) => requests.filter((request) => request.path === path),
  };
}

export async function createAlertReceiver(t, respond = answerByDefault) {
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

  return describeReceiver(`http://${LOOPBACK}:${server.address().port}`, requests);
}
