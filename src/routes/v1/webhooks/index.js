import {
  assertNotificationConfig,
  findNotificationProvider,
  listWebhookProviders,
  readProviderSettings,
} from '#core/notification/providers/index.js';
import { useFormParser } from '#core/schema/form.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import {
  postTelegramUpdate,
  postTelegramUpdateSchema,
  readTelegramCheck,
  readWebhookCheck,
  readWebhookHandler,
  readWebhookSchema,
} from './controller.js';

const UNLIMITED_PUBLIC = Object.freeze({ auth: false, rateLimit: false });

// The bot is no provider of reports: its webhook takes the updates of its chats, in JSON, with a limit of its own.
function useTelegramRoute(fastify, settings) {
  fastify.post(`/${NOTIFICATION_PROVIDER.TELEGRAM}`, {
    schema: postTelegramUpdateSchema,
    security: UNLIMITED_PUBLIC,
    bodyLimit: fastify.config.notification.telegram.webhookBodyLimit,
    onRequest: readTelegramCheck(settings),
  }, postTelegramUpdate);
}

// The form parser of this folder, which autoload keeps a scope of its own, keeps the text the signature covers. No
// limiter: the signature is the gate, and a report refused with 429 is one a provider does not send again. A provider
// that is off has no route, and its address is a 404.
export default async function useWebhookRoutes(fastify) {
  const { config } = fastify;

  assertNotificationConfig(config);
  useFormParser(fastify, { isRawKept: true });

  listWebhookProviders(config).forEach((provider) => {
    fastify.post(`/${provider.id}`, {
      schema: readWebhookSchema(provider),
      security: UNLIMITED_PUBLIC,
      preValidation: readWebhookCheck(provider, readProviderSettings(config, provider)),
    }, readWebhookHandler(provider));
  });

  const bot = readProviderSettings(config, findNotificationProvider(NOTIFICATION_PROVIDER.TELEGRAM));

  if (bot !== null) {
    useTelegramRoute(fastify, bot);
  }
}
