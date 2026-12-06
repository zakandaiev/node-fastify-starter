import { alert } from '#core/alert/index.js';
import { AppError } from '#core/error/index.js';
import { applyDeliveryReport } from '#core/notification/report.js';
import { createSchema } from '#core/schema/create-schema.js';
import { withBodyMediaType } from '#core/schema/form.js';
import { deriveWebhookSecret } from '#core/telegram/bot-api.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { takeTelegramUpdate } from '#modules/users/telegram.service.js';
import { mapSeries } from '#utils/async.js';
import { timingSafeEqual } from '#utils/hash.js';
import { freezeDeep } from '#utils/object.js';

const TAGS = Object.freeze(['Webhooks']);

const KEY_SEPARATOR = ':';
const REFUSED_KEY = 'webhook-refused';
const REFUSED_TITLE = 'Webhook refused';
const REFUSED_LOG_MESSAGE = 'Webhook refused: no valid signature';
const REFUSED_ALERT_MESSAGE = 'A webhook of a provider came without a valid signature: a forged request is refused so, and so is every report after a rotated secret, a changed address of the app or a proxy that rewrites the request, which the provider does not send again';
const BOT_REFUSED_ALERT_MESSAGE = 'An update came to the webhook of the bot without its secret: a forged request is refused so, and so is every update after a new token of the bot until npm run telegram:webhook gives Telegram the secret of that token';

function closedObject(description, properties) {
  return {
    type: 'object',
    properties,
    additionalProperties: false,
    description,
  };
}

const telegramChat = closedObject('The chat', {
  id: { type: 'integer', description: 'The id of the chat: of a private chat, the id of its user' },
  type: { type: 'string', description: 'private, group, supergroup or channel' },
});

// Of an update, what the bot reads, every field optional: an update of another kind is answered as any other.
const telegramUpdate = freezeDeep({
  properties: {
    update_id: { type: 'integer', description: 'The number Telegram gives the update' },
    message: closedObject('A message to the bot', {
      date: { type: 'integer', description: 'When it was sent, in Unix seconds' },
      text: { type: 'string', description: 'Its text: "/start <token>" when a deep link was opened' },
      chat: telegramChat,
      from: closedObject('Its sender', {
        language_code: { type: 'string', description: 'The language of the Telegram of the sender' },
      }),
    }),
    my_chat_member: closedObject('A change of the bot in a chat', {
      date: { type: 'integer', description: 'When it changed, in Unix seconds' },
      chat: telegramChat,
      new_chat_member: closedObject('The bot in the chat now', {
        status: { type: 'string', description: 'kicked once the user blocked the bot, member once they unblocked it' },
      }),
    }),
  },
  example: {
    update_id: 815001234,
    message: {
      date: 1764583200,
      text: '/start Hq3kT0vYp9XcL2mN8bR5sW1aZ7eU4iO6gJdFqPxKyCw',
      chat: { id: 123456789, type: 'private' },
      from: { language_code: 'uk' },
    },
  },
});

// The answer tells no more than 401: neither the secret expected nor what was wrong. A run of refusals is told once.
async function refuseWebhook(request, provider, message) {
  request.log.warn({ webhook: { provider } }, REFUSED_LOG_MESSAGE);
  await alert({
    title: REFUSED_TITLE,
    dedupeKey: [REFUSED_KEY, provider].join(KEY_SEPARATOR),
    throttleClass: THROTTLE_CLASS.WARNING,
    isDetached: true,
    request,
    error: { message, provider },
  });

  throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
}

// A preValidation hook, after the parser kept the raw body and before the schema strips what it does not name, which the
// signature covers too.
export function readWebhookCheck(provider, settings) {
  return async function checkWebhook(request) {
    if (provider.verifyWebhook(request, { settings, config: request.server.config })) {
      return true;
    }

    return refuseWebhook(request, provider.id, REFUSED_ALERT_MESSAGE);
  };
}

// One report after another, each its own statement: a provider sends one at a time, and a failure of the database is a
// 5xx the provider may or may not send again.
export function readWebhookHandler(provider) {
  return async function postWebhook(request, reply) {
    await mapSeries(provider.parseWebhook(request), (report) => applyDeliveryReport({
      provider: provider.id,
      channel: provider.channel,
      ...report,
    }));

    return reply.noContent();
  };
}

// The body under the media type the provider posts: another one is a 415, and the form is coerced as a query is.
export function readWebhookSchema(provider) {
  const { mediaType, query, body } = provider.webhook;
  const schema = createSchema({ properties: { ...query, ...body } })
    .meta({
      tags: TAGS,
      summary: `Take the delivery reports of ${provider.id}`,
      description: 'The provider posts what became of a message it took: delivered, or never will be. Another body than its form is 415, and a form is taken only with the signature of the provider over its address and every parameter, otherwise 401; a signed one answers 204 whatever it reports, an unknown or a late one too',
    })
    .query(Object.keys(query))
    .body(Object.keys(body))
    .response(HTTP_STATUS.NO_CONTENT)
    .defaultResponses()
    .build();

  return withBodyMediaType(schema, mediaType);
}

// An onRequest hook, before the body is read: Telegram sends the secret npm run telegram:webhook gave it, which the token
// of the bot derives.
export function readTelegramCheck(settings) {
  const secret = deriveWebhookSecret(settings.botToken);

  return async function checkTelegramSecret(request) {
    if (timingSafeEqual(request.headers[HEADER.X_TELEGRAM_BOT_API_SECRET_TOKEN], secret)) {
      return true;
    }

    return refuseWebhook(request, NOTIFICATION_PROVIDER.TELEGRAM, BOT_REFUSED_ALERT_MESSAGE);
  };
}

export async function postTelegramUpdate(request, reply) {
  await takeTelegramUpdate(request.body);

  return reply.noContent();
}

export const postTelegramUpdateSchema = createSchema(telegramUpdate)
  .meta({
    tags: TAGS,
    summary: 'Take the updates of the bot',
    description: 'Telegram posts what happened in the chats of the bot. "/start <token>" of a live deep link in a private chat links that chat to the user the link was made for, unless another account holds it. A bare /start, or a /start <token> that links no new chat, in a private chat gets a reply of the bot: a chat linked already hears that its notices come there, and loses a mark of a blocked bot; another, that it is linked to another account, or that it needs a new link, as a link is judged live at the moment of the message. /stop in a private chat unlinks it from the account that holds it, which the chat, the inbox and a confirmed email are told; a chat no account holds hears that it needs a new link. Any other message gets no reply. A user who blocks the bot marks the chat undeliverable and is told in the inbox, one who unblocks it clears the mark. Taken only with the secret npm run telegram:webhook gave Telegram, in X-Telegram-Bot-Api-Secret-Token, otherwise 401 before the body is read; every update so sent answers 204 whatever it holds, and a failure of the database a 5xx, which Telegram sends again',
  })
  .body(Object.keys(telegramUpdate.properties))
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();
