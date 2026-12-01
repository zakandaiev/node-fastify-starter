import { initEnv } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { findUpstreamError } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { setTelegramWebhook } from '#modules/users/telegram.service.js';

const LABEL = 'Telegram webhook';
const HTTPS = 'https';

// The verdict lines are the output; a call that failed on its way writes its own line.
const LOG_LEVEL = 'warn';

const EXIT_OK = 0;
const EXIT_FAILED = 1;

function readRefusal(config) {
  if (!findNotificationChannel(NOTIFICATION_CHANNEL.TELEGRAM).isEnabled(config)) {
    return 'the bot has no settings, set APP_TELEGRAM_BOT_TOKEN and APP_TELEGRAM_BOT_USERNAME';
  }

  return config.app.protocol === HTTPS
    ? null
    : `Telegram posts updates to an address of https alone, set APP_PROTOCOL=${HTTPS}`;
}

function describeAnswer({
  url,
  isSet,
  status,
  answer,
}) {
  return isSet
    ? `✅ ${LABEL} set: ${url}, Telegram answered ${JSON.stringify(answer)}`
    : `❌ ${LABEL} not set: Telegram answered ${status} ${JSON.stringify(answer)}`;
}

// Gives Telegram the address of the route and its secret, for real: once per deploy whose address or bot token changed.
export async function runTelegramWebhook({ readConfig, print = console.log } = {}) {
  try {
    const config = readConfig();
    const refusal = readRefusal(config);

    if (refusal !== null) {
      print(`❌ ${LABEL} failed: ${refusal}`);

      return EXIT_FAILED;
    }

    const context = createContext({ config, log: createLogger({ level: LOG_LEVEL }) });
    const result = await runInContext(context, () => setTelegramWebhook());

    print(describeAnswer(result));

    return result.isSet
      ? EXIT_OK
      : EXIT_FAILED;
  } catch (error) {
    // A failure of the way there comes as the error of a 502 route, whose cause tells what failed.
    print(`❌ ${LABEL} failed: ${(findUpstreamError(error) ?? error).message}`);

    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exitCode = await runTelegramWebhook({ readConfig: () => createConfig(initEnv()) });
}
