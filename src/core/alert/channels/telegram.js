import {
  delivered,
  DELIVERY_FAILURE,
  describeUnreachable,
  notDelivered,
} from '#core/alert/channels/delivery.js';
import {
  readFooter,
  renderBlocks,
  SUPPRESSED_ICON,
  SUPPRESSED_LABEL,
} from '#core/alert/channels/markup.js';
import {
  BOT_API_REFUSAL,
  callBotApi,
  isBotApiSuccess,
  readBotApiRefusal,
  TELEGRAM_MAX_LENGTH,
} from '#core/telegram/bot-api.js';
import { ALERT_CHANNEL } from '#enums/alert-channel.js';
import { isString } from '#utils/type.js';

const PARSE_MODE = 'MarkdownV2';
const SEND_METHOD = 'sendMessage';

const SERVICE = 'alert-telegram';

// One character of these left unescaped, and Telegram refuses the whole message with "can't parse entities".
const TEXT_SPECIAL_REGEXP = /[_*[\]()~`>#+\-=|{}.!\\]/g;
const CODE_SPECIAL_REGEXP = /[`\\]/g;
const ESCAPE = '\\$&';

// The chat of the alerts is a group: a user who blocked the bot is one more chat it may not write to. Only a refusal of
// the text itself is final.
const REFUSAL_FAILURES = Object.freeze({
  [BOT_API_REFUSAL.TOKEN]: DELIVERY_FAILURE.REJECTED_TOKEN,
  [BOT_API_REFUSAL.RATE_LIMITED]: DELIVERY_FAILURE.RATE_LIMITED,
  [BOT_API_REFUSAL.MIGRATED]: DELIVERY_FAILURE.CHAT_MIGRATED,
  [BOT_API_REFUSAL.BLOCKED]: DELIVERY_FAILURE.REJECTED_CHAT,
  [BOT_API_REFUSAL.CHAT]: DELIVERY_FAILURE.REJECTED_CHAT,
  [BOT_API_REFUSAL.TEXT]: DELIVERY_FAILURE.REJECTED_TEXT,
  [BOT_API_REFUSAL.FAILED]: DELIVERY_FAILURE.FAILED,
});

const HINTS = Object.freeze({
  [DELIVERY_FAILURE.UNREACHABLE]: 'the Bot API cannot be reached from here: network, DNS or the deadline',
  [DELIVERY_FAILURE.REJECTED_TOKEN]: 'the bot token in APP_ALERT_TELEGRAM_BOT_TOKEN is revoked or wrong',
  [DELIVERY_FAILURE.CHAT_MIGRATED]: 'the group was upgraded to a supergroup and got a new id: put it into APP_ALERT_TELEGRAM_CHAT_ID and restart',
  [DELIVERY_FAILURE.REJECTED_CHAT]: 'check APP_ALERT_TELEGRAM_CHAT_ID and that the bot is still a member of the group',
  [DELIVERY_FAILURE.REJECTED_TEXT]: 'Telegram refused the text itself, a bug of its render: the same alert would fail again, so its dedupe key is kept',
  [DELIVERY_FAILURE.RATE_LIMITED]: 'Telegram asks to wait before the next message',
  [DELIVERY_FAILURE.FAILED]: 'Telegram refused the message for a reason of its own',
});

function escapeText(text) {
  return text.replace(TEXT_SPECIAL_REGEXP, ESCAPE);
}

function escapeCode(text) {
  return text.replace(CODE_SPECIAL_REGEXP, ESCAPE);
}

function measureCode(text) {
  return text.length + (text.match(CODE_SPECIAL_REGEXP)?.length ?? 0);
}

function frameBlock(block) {
  return isString(block.value)
    ? { before: `*${block.name}:* \``, after: '`' }
    : { before: `*${block.name}:*\n\`\`\`json\n`, after: '\n```' };
}

function render(message) {
  return {
    text: renderBlocks(message, {
      maxLength: TELEGRAM_MAX_LENGTH,
      header: `${message.icon} *${escapeText(message.title)}*`,
      footer: readFooter(message, (count) => `${SUPPRESSED_ICON} *${escapeText(SUPPRESSED_LABEL)}* ${count}`),
      frame: frameBlock,
      escape: escapeCode,
      measure: measureCode,
    }),
    parse_mode: PARSE_MODE,
    disable_notification: message.isSilent,
    link_preview_options: { is_disabled: true },
  };
}

// The new id of a migrated group is never passed on: the id of the group lives in the environment only.
function describeRefusal(status, answer) {
  const reason = REFUSAL_FAILURES[readBotApiRefusal(status, answer)];

  return notDelivered(reason, {
    status,
    description: isString(answer?.description)
      ? answer.description
      : undefined,
    retryAfter: reason === DELIVERY_FAILURE.RATE_LIMITED
      ? answer?.parameters?.retry_after
      : undefined,
    hint: HINTS[reason],
  });
}

async function send(rendered, { settings, config }) {
  try {
    const { status, answer } = await callBotApi(SEND_METHOD, {
      apiUrl: config.alert.telegramApiUrl,
      botToken: settings.botToken,
      body: { chat_id: settings.chatId, ...rendered },
      service: SERVICE,
      timeout: config.alert.sendTimeout,
    });

    return isBotApiSuccess(status, answer)
      ? delivered()
      : describeRefusal(status, answer);
  } catch (error) {
    return describeUnreachable(error, HINTS[DELIVERY_FAILURE.UNREACHABLE]);
  }
}

export const telegramChannel = Object.freeze({
  name: ALERT_CHANNEL.TELEGRAM,
  render,
  send,
});
