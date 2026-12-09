import { SCHEMA_LIMITS } from '#config/schema.js';
import { TELEGRAM_API_URL } from '#config/telegram.js';

function readTelegram(env) {
  if (!env.APP_ALERT_TELEGRAM_BOT_TOKEN) {
    return null;
  }

  return Object.freeze({
    botToken: env.APP_ALERT_TELEGRAM_BOT_TOKEN,
    chatId: env.APP_ALERT_TELEGRAM_CHAT_ID,
  });
}

function readWebhook(url) {
  return url
    ? Object.freeze({ url })
    : null;
}

export function createAlertConfig(env) {
  return Object.freeze({
    channels: Object.freeze({
      telegram: readTelegram(env),
      webhook: readWebhook(env.APP_ALERT_WEBHOOK_URL),
      slack: readWebhook(env.APP_ALERT_SLACK_URL),
      discord: readWebhook(env.APP_ALERT_DISCORD_URL),
    }),

    telegramApiUrl: TELEGRAM_API_URL,

    dedupeTtl: '1h',

    throttleWindow: '1m',

    suppressedTtl: '1d',

    sendTimeout: '10s',

    memoryMaxEntries: 1000,

    logApiKey: env.APP_LOG_API_KEY ?? null,

    intake: Object.freeze({
      bodyLimit: SCHEMA_LIMITS.reportMaxLength,
    }),
  });
}
