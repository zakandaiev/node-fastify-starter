import { AppError } from '#core/error/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { PUSH_MESSAGE_MAX_BYTES, renderNotification } from '#core/notification/render.js';
import { SMS_MAX_LENGTH } from '#core/notification/sms.js';
import { findNotificationTemplate, NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { createSchema } from '#core/schema/create-schema.js';
import { TELEGRAM_MAX_LENGTH } from '#core/telegram/bot-api.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { LOCALE } from '#enums/locale.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { enumOf, nullable } from '#schemas/common/field.js';
import { properties as notificationProperties } from '#schemas/entity/notification.js';
import { freezeDeep, pick } from '#utils/object.js';

const TAGS = Object.freeze(['Dev']);

const DEV_RULE = 'There in dev mode only, for whoever asks: it shows the example payload of a template, nobody\'s data. A moment is named in UTC';

const preview = freezeDeep({
  properties: {
    type: enumOf(Object.keys(NOTIFICATION_TEMPLATES), 'Type of the notification: one a template is written for'),
    locale: enumOf(Object.values(LOCALE), 'Language to write it in; the default language of the notifications without it'),
    web: nullable({
      type: 'object',
      properties: pick(notificationProperties, ['title', 'body', 'url']),
      description: 'What the web channel shows; null for a type without it',
    }),
    email: nullable({
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Subject' },
        text: { type: 'string', description: 'The part of plain text' },
        html: { type: 'string', description: 'The part of HTML: a whole document' },
      },
      description: 'The email; null for a type without one',
    }),
    sms: nullable({
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: SMS_MAX_LENGTH, description: `The text, at most ${SMS_MAX_LENGTH} characters: one segment` },
      },
      description: 'The SMS; null for a type without one',
    }),
    telegram: nullable({
      type: 'object',
      properties: {
        text: {
          type: 'string',
          maxLength: TELEGRAM_MAX_LENGTH,
          description: `The text with the HTML markup of the Bot API, at most ${TELEGRAM_MAX_LENGTH} characters`,
        },
      },
      description: 'The Telegram message; null for a type without one',
    }),
    push: nullable({
      type: 'object',
      properties: pick(notificationProperties, ['title', 'body', 'url']),
      description: `What a push shows, at most ${PUSH_MESSAGE_MAX_BYTES} bytes of JSON; null for a type without one`,
    }),
  },
  example: {
    type: NOTIFICATION_TYPE.USER_WELCOME,
    locale: LOCALE.EN,
    web: { title: 'Welcome to Node Fastify Starter', body: 'Anna, your account is ready.', url: '/' },
    email: {
      subject: 'Welcome to Node Fastify Starter',
      text: 'Welcome to Node Fastify Starter\n\nHi Anna,\n\nYour account is ready. We are glad to have you with us.',
      html: '<!DOCTYPE html><html lang="en">...</html>',
    },
    sms: null,
    telegram: null,
    push: null,
  },
});

function readLocale(request) {
  return resolveLocale(request.query.locale);
}

function renderExample(request, channel) {
  const { type } = request.params;

  return renderNotification({
    type,
    channel,
    payload: findNotificationTemplate(type).example,
    locale: readLocale(request),
  });
}

export async function getNotificationPreview(request, reply) {
  return reply.ok({
    type: request.params.type,
    locale: readLocale(request),
    web: renderExample(request, NOTIFICATION_CHANNEL.WEB),
    email: renderExample(request, NOTIFICATION_CHANNEL.EMAIL),
    sms: renderExample(request, NOTIFICATION_CHANNEL.SMS),
    telegram: renderExample(request, NOTIFICATION_CHANNEL.TELEGRAM),
    push: renderExample(request, NOTIFICATION_CHANNEL.PUSH),
  });
}

export const getNotificationPreviewSchema = createSchema(preview)
  .meta({
    tags: TAGS,
    summary: 'Render a notification of each channel from the example of its template',
    description: DEV_RULE,
  })
  .params(['type'])
  .query(['locale'])
  .response(HTTP_STATUS.OK, { data: Object.keys(preview.properties) })
  .defaultResponses()
  .build();

// A file, not JSON: the response contract lets a route of another media type answer with reply.send().
export async function getNotificationEmail(request, reply) {
  const email = renderExample(request, NOTIFICATION_CHANNEL.EMAIL);

  if (email === null) {
    throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
  }

  return reply.type(MEDIA_TYPE.HTML_UTF8).send(email.html);
}

// The email is a document of its own, as a mail client shows it.
export const getNotificationEmailSchema = createSchema(preview)
  .meta({
    tags: TAGS,
    summary: 'Show the email of a notification as a browser shows a page',
    description: `${DEV_RULE}. A type without an email answers 404`,
  })
  .params(['type'])
  .query(['locale'])
  .response(HTTP_STATUS.OK, { mediaType: MEDIA_TYPE.HTML, description: 'The part of HTML of the email: a whole document' })
  .defaultResponses()
  .build();
