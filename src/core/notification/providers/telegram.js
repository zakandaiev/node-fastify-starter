import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  isRefusalByServer,
  PROVIDER_FAILURE_REASON,
  ProviderRefusal,
  readProviderCode,
} from '#core/notification/providers/failure.js';
import {
  BOT_API_REFUSAL,
  callBotApi,
  isBotApiSuccess,
  readBotApiRefusal,
} from '#core/telegram/bot-api.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { isPositiveInteger } from '#utils/type.js';

const SERVICE = 'telegram-bot';
const SEND_METHOD = 'sendMessage';
const PARSE_MODE = 'HTML';
const ERROR_CODE_KEY = 'error_code';

const FAILURE_REASON = Object.freeze({
  BLOCKED: 'blocked',
  CHAT: 'chat',
  TEXT: 'text',
});

// A user who blocked the bot or deleted the account refuses every message to the chat. A chat the bot does not know is
// one linked to another bot, whose token the app holds now: a person must look, as at a text a template got wrong.
const REFUSAL_FAILURES = Object.freeze({
  [BOT_API_REFUSAL.BLOCKED]: Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: FAILURE_REASON.BLOCKED }),
  [BOT_API_REFUSAL.TOKEN]: Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.AUTH }),
  [BOT_API_REFUSAL.CHAT]: Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: FAILURE_REASON.CHAT }),
  [BOT_API_REFUSAL.MIGRATED]: Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: FAILURE_REASON.CHAT }),
  [BOT_API_REFUSAL.TEXT]: Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: FAILURE_REASON.TEXT }),
});

// What the refusal is about is read here, where its description is at hand: the description may quote the text, and
// leaves neither in the error nor in a log.
function toRefusal(status, answer) {
  const refusal = new ProviderRefusal({
    provider: NOTIFICATION_PROVIDER.TELEGRAM,
    status,
    providerCode: readProviderCode(answer, ERROR_CODE_KEY),
  });

  return Object.assign(refusal, { botApiRefusal: readBotApiRefusal(status, answer) });
}

function readMessageId(answer) {
  const id = answer.result?.message_id;

  return isPositiveInteger(id)
    ? String(id)
    : null;
}

// The recipient is the id of a private chat, which is the id of its user.
async function send(message, recipient, { settings, config }) {
  const { status, answer } = await callBotApi(SEND_METHOD, {
    apiUrl: settings.apiUrl,
    botToken: settings.botToken,
    body: {
      chat_id: recipient,
      text: message.text,
      parse_mode: PARSE_MODE,
      link_preview_options: { is_disabled: true },
    },
    service: SERVICE,
    timeout: config.notification.channelTimeout,
  });

  if (!isBotApiSuccess(status, answer)) {
    throw toRefusal(status, answer);
  }

  return { providerMessageId: readMessageId(answer) };
}

function classifyRefusal(refusal) {
  if (isRefusalByServer(refusal)) {
    return classifyServerRefusal(refusal);
  }

  return Object.hasOwn(REFUSAL_FAILURES, refusal.botApiRefusal)
    ? { ...REFUSAL_FAILURES[refusal.botApiRefusal] }
    : classifyAppRefusal(refusal);
}

function classify(error) {
  return error instanceof ProviderRefusal
    ? classifyRefusal(error)
    : classifyWayFailure(error);
}

// No webhook of delivery reports: the webhook of the bot takes the updates of its chats, a route of its own.
export const telegramProvider = Object.freeze({
  id: NOTIFICATION_PROVIDER.TELEGRAM,
  channel: NOTIFICATION_CHANNEL.TELEGRAM,
  callingCodes: null,
  maxCalls: 1,
  send,
  classify,
});
