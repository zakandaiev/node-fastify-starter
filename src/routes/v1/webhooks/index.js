import {
  assertNotificationConfig,
  findNotificationProvider,
  listWebhookProviders,
  readProviderSettings,
} from '#core/notification/providers/index.js';
import { useFormParser } from '#core/schema/form.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import * as controller from './controller.js';

const UNLIMITED_PUBLIC = Object.freeze({ auth: false, rateLimit: false });

function useTelegramRoute(fastify, settings) {
  fastify.post(`/${NOTIFICATION_PROVIDER.TELEGRAM}`, {
    schema: controller.postTelegramUpdateSchema,
    security: UNLIMITED_PUBLIC,
    bodyLimit: fastify.config.notification.telegram.webhookBodyLimit,
    onRequest: controller.readTelegramCheck(settings),
  }, controller.postTelegramUpdate);
}

// The form parser of this folder, which autoload keeps a scope of its own, keeps the text the signature covers. No
// limiter: the signature is the gate, and a report refused with 429 is one a provider does not send again.
export default async function useWebhookRoutes(fastify) {
  const { config } = fastify;

  assertNotificationConfig(config);
  useFormParser(fastify, { isRawKept: true });

  listWebhookProviders(config).forEach((provider) => {
    fastify.post(`/${provider.id}`, {
      schema: controller.readWebhookSchema(provider),
      security: UNLIMITED_PUBLIC,
      preValidation: controller.readWebhookCheck(provider, readProviderSettings(config, provider)),
    }, controller.readWebhookHandler(provider));
  });

  const bot = readProviderSettings(config, findNotificationProvider(NOTIFICATION_PROVIDER.TELEGRAM));

  if (bot !== null) {
    useTelegramRoute(fastify, bot);
  }
}
