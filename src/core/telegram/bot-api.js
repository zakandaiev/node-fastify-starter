import { fetchUpstream } from '#core/http/index.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { hmac } from '#utils/hash.js';
import {
  isNonEmptyString,
  isObject,
  isString,
  parseJsonObject,
} from '#utils/type.js';

// What a refusal of the Bot API is about: Telegram tells it by the status and the words of its description alone.
export const BOT_API_REFUSAL = Object.freeze({
  TOKEN: 'token',
  RATE_LIMITED: 'rate-limited',
  MIGRATED: 'migrated',
  BLOCKED: 'blocked',
  CHAT: 'chat',
  TEXT: 'text',
  FAILED: 'failed',
});

// sendMessage takes 4096 characters once the markup is parsed: the raw text is counted, which is longer.
export const TELEGRAM_MAX_LENGTH = 4096;

const SIGNATURE = 'callBotApi(method, { apiUrl, botToken, body, service, timeout })';

// The name of a method goes into the path after the token: anything but letters could change the address.
const METHOD_REGEXP = /^[A-Za-z]+$/;
const TOKEN_PATH_PREFIX = '/bot';
const PATH_SEPARATOR = '/';

const TOKEN_REFUSED_STATUSES = Object.freeze([HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.NOT_FOUND]);

// Matched as fragments of the description in lower case.
const MIGRATED_DESCRIPTIONS = Object.freeze(['upgraded to a supergroup']);
const BLOCKED_DESCRIPTIONS = Object.freeze(['bot was blocked by the user', 'user is deactivated']);
const CHAT_DESCRIPTIONS = Object.freeze([
  'chat not found',
  'user not found',
  'peer_id_invalid',
  'chat_id is empty',
  'not enough rights',
  'have no rights',
]);
const TEXT_DESCRIPTIONS = Object.freeze([
  "can't parse entities",
  'message is too long',
  'message text is empty',
  'text must be non-empty',
  'must be encoded in utf-8',
]);

// Telegram takes 1 to 256 characters of A-Z, a-z, 0-9, "_" and "-" for the secret of a webhook: base64url of an HMAC is
// 43 of them.
const WEBHOOK_SECRET_LABEL = 'telegram-webhook';
const WEBHOOK_SECRET_OPTIONS = Object.freeze({ encoding: 'base64url' });

function isMethodName(value) {
  return isString(value) && METHOD_REGEXP.test(value);
}

// Every status resolves with the answer as JSON, or null for a body that is no JSON object; a failure of the way there
// rejects as fetchUpstream() does. The token rides in the path, and the log names it "***".
export async function callBotApi(method, {
  apiUrl,
  botToken,
  body = {},
  service,
  timeout,
} = {}) {
  if (!isMethodName(method) || !isNonEmptyString(apiUrl) || !isNonEmptyString(botToken) || !isObject(body)) {
    throw new TypeError(`${SIGNATURE} requires the name of a method, the address of the Bot API, the token of the bot and a plain object for the body`);
  }

  const { status, text } = await fetchUpstream(`${apiUrl}${TOKEN_PATH_PREFIX}${botToken}${PATH_SEPARATOR}${method}`, {
    service,
    method: HTTP_METHOD.POST,
    json: body,
    timeout,
    secrets: [botToken],
  });

  return { status, answer: parseJsonObject(text) };
}

export function isBotApiSuccess(status, answer) {
  return status === HTTP_STATUS.OK && answer?.ok === true;
}

function hasDescription(answer, fragments) {
  const description = isString(answer?.description)
    ? answer.description.toLowerCase()
    : '';

  return fragments.some((fragment) => description.includes(fragment));
}

function readForbidden(answer) {
  return hasDescription(answer, BLOCKED_DESCRIPTIONS)
    ? BOT_API_REFUSAL.BLOCKED
    : BOT_API_REFUSAL.CHAT;
}

function readBadRequest(answer) {
  if (answer?.parameters?.migrate_to_chat_id || hasDescription(answer, MIGRATED_DESCRIPTIONS)) {
    return BOT_API_REFUSAL.MIGRATED;
  }

  if (hasDescription(answer, CHAT_DESCRIPTIONS)) {
    return BOT_API_REFUSAL.CHAT;
  }

  return hasDescription(answer, TEXT_DESCRIPTIONS)
    ? BOT_API_REFUSAL.TEXT
    : BOT_API_REFUSAL.FAILED;
}

export function readBotApiRefusal(status, answer) {
  if (TOKEN_REFUSED_STATUSES.includes(status)) {
    return BOT_API_REFUSAL.TOKEN;
  }

  if (status === HTTP_STATUS.TOO_MANY_REQUESTS) {
    return BOT_API_REFUSAL.RATE_LIMITED;
  }

  if (status === HTTP_STATUS.FORBIDDEN) {
    return readForbidden(answer);
  }

  return status === HTTP_STATUS.BAD_REQUEST
    ? readBadRequest(answer)
    : BOT_API_REFUSAL.FAILED;
}

// The same for the route that checks the secret and the script that registers it: no setting of its own to keep apart.
export function deriveWebhookSecret(botToken) {
  if (!isNonEmptyString(botToken)) {
    throw new TypeError('deriveWebhookSecret(botToken) requires the token of the bot');
  }

  return hmac(WEBHOOK_SECRET_LABEL, botToken, WEBHOOK_SECRET_OPTIONS);
}
