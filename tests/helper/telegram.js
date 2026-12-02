import { createTestConfig } from '#root/tests/helper/config.js';
import { createSmsReceiver } from '#root/tests/helper/sms.js';
import { compact } from '#utils/object.js';
import { createHmac } from 'node:crypto';

// Never a real bot: the provider of the tests points at the receiver below. The token and the name have the formats the
// env schema takes; the bot of the alerts in tests/helper/alert.js is another one.
export const TELEGRAM_BOT_ENV = Object.freeze({
  APP_TELEGRAM_BOT_TOKEN: '987654321:notices-token_for-the-test',
  APP_TELEGRAM_BOT_USERNAME: 'AcmeNoticesBot',
});

export const BOT_API_METHOD = Object.freeze({
  SEND_MESSAGE: 'sendMessage',
  SET_WEBHOOK: 'setWebhook',
});

// The id the receiver gives every message it takes by default.
export const BOT_API_MESSAGE_ID = 4711;

const PATH_SEPARATOR = '/';
const PRIVATE_CHAT = 'private';

const MS_IN_SECOND = 1000;
const LINE_SEPARATOR = '\n';

export function toBotApiPath(method, botToken = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN) {
  return `/bot${botToken}/${method}`;
}

export function readBotApiMethod(request) {
  return request.path.slice(request.path.lastIndexOf(PATH_SEPARATOR) + 1);
}

// A refusal as the Bot API writes it: the status once more as error_code, a description, and parameters for a few.
export function refuseBotApiCall(status, description, parameters) {
  return {
    status,
    body: compact({
      ok: false,
      error_code: status,
      description,
      parameters,
    }),
  };
}

// The answers of the Bot API the tests refuse with, as Telegram words them.
export const BOT_API_REFUSALS = Object.freeze({
  BLOCKED: refuseBotApiCall(403, 'Forbidden: bot was blocked by the user'),
  DEACTIVATED: refuseBotApiCall(403, 'Forbidden: user is deactivated'),
  NOT_STARTED: refuseBotApiCall(403, "Forbidden: bot can't initiate conversation with a user"),
  CHAT_NOT_FOUND: refuseBotApiCall(400, 'Bad Request: chat not found'),
  UNPARSABLE: refuseBotApiCall(400, "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 0"),
  UNAUTHORIZED: refuseBotApiCall(401, 'Unauthorized'),
  RATE_LIMITED: refuseBotApiCall(429, 'Too Many Requests: retry after 7', { retry_after: 7 }),
  UNAVAILABLE: refuseBotApiCall(502, 'Bad Gateway'),
});

// What the receiver answers when a test does not: sendMessage takes the message, setWebhook sets the webhook, and a
// method it does not know is a 404, as Telegram answers one.
export function answerBotApiByDefault(request) {
  const method = readBotApiMethod(request);

  if (method === BOT_API_METHOD.SEND_MESSAGE) {
    return {
      status: 200,
      body: {
        ok: true,
        result: {
          message_id: BOT_API_MESSAGE_ID,
          chat: { id: Number(request.body.chat_id), type: PRIVATE_CHAT },
          text: request.body.text,
        },
      },
    };
  }

  if (method === BOT_API_METHOD.SET_WEBHOOK) {
    return { status: 200, body: { ok: true, result: true, description: 'Webhook was set' } };
  }

  return refuseBotApiCall(404, 'Not Found');
}

// A local Bot API, so that no test writes to Telegram: the receiver of the SMS providers records the calls and answers
// them, by default as the Bot API does.
export async function createBotApiReceiver(t, respond = answerBotApiByDefault) {
  const receiver = await createSmsReceiver(t, async (request) => (await respond(request)) ?? answerBotApiByDefault(request));

  return {
    ...receiver,
    findCalls: (method) => receiver.requests.filter((request) => readBotApiMethod(request) === method),
  };
}

// The telegram section of a config whose bot of the env points at the receiver: createTestConfig() merges it over the
// notification section of the tests.
export function readTelegramSection(receiver, { env = TELEGRAM_BOT_ENV, ...telegram } = {}) {
  const base = createTestConfig({ env }).notification.telegram;
  const providers = Object.fromEntries(Object.entries(base.providers).map(([id, settings]) => [
    id,
    settings === null
      ? null
      : { ...settings, apiUrl: receiver.url },
  ]));

  return { ...base, providers, ...telegram };
}

// initData as Telegram signs it, by node:crypto and not by the code under test: every field but the hash, sorted by
// name, "name=value" a line, under the HMAC-SHA256 of the token keyed by "WebAppData". The user goes in as JSON, and
// auth_date is now unless the fields name one.
export function signInitData({ user, ...fields } = {}, botToken = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN) {
  const signed = compact({
    auth_date: String(Math.floor(Date.now() / MS_IN_SECOND)),
    ...fields,
    user: user === undefined ? undefined : JSON.stringify(user),
  });
  const checkString = Object.keys(signed).sort().map((name) => `${name}=${signed[name]}`).join(LINE_SEPARATOR);
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = createHmac('sha256', secret).update(checkString).digest('hex');

  return new URLSearchParams({ ...signed, hash }).toString();
}
