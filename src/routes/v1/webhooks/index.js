import {
  assertNotificationConfig,
  findNotificationProvider,
  listWebhookProviders,
  readProviderSettings,
} from '#core/notification/providers/index.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { parseFormText } from '#utils/encoding.js';
import {
  postTelegramUpdate,
  postTelegramUpdateSchema,
  readTelegramCheck,
  readWebhookCheck,
  readWebhookHandler,
  readWebhookSchema,
} from './controller.js';

const RAW_BODY = 'rawBody';

const UNLIMITED_PUBLIC = Object.freeze({ auth: false, rateLimit: false });

// The signature of a form covers its text as sent: the parser keeps it beside the params.
function parseForm(request, body, done) {
  request[RAW_BODY] = body;
  done(null, parseFormText(body));
}

// The bot is no provider of reports: its webhook takes the updates of its chats, in JSON, with a limit of its own.
function useTelegramRoute(fastify, settings) {
  fastify.post(`/${NOTIFICATION_PROVIDER.TELEGRAM}`, {
    schema: postTelegramUpdateSchema,
    security: UNLIMITED_PUBLIC,
    bodyLimit: fastify.config.notification.telegram.webhookBodyLimit,
    onRequest: readTelegramCheck(settings),
  }, postTelegramUpdate);
}

// The only routes that take a form: its parser lives in this folder, which autoload keeps a scope of its own, so a
// cross-site form posted anywhere else is still a 415. No limiter: the signature is the gate, and a report refused with
// 429 is one a provider does not send again. A provider that is off has no route, and its address is a 404.
export default async function useWebhookRoutes(fastify) {
  const { config } = fastify;

  assertNotificationConfig(config);

  fastify.decorateRequest(RAW_BODY, null);
  fastify.addContentTypeParser(MEDIA_TYPE.FORM_URLENCODED, { parseAs: 'string' }, parseForm);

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
