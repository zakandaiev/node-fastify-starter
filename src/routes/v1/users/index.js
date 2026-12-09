import { IMAGE_INPUT_TYPES } from '#core/image/profile.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { assertNotificationConfig } from '#core/notification/providers/index.js';
import { assertVerificationConfig } from '#core/verification/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { SCOPE } from '#enums/scope.js';
import { freezeDeep } from '#utils/object.js';
import * as controller from './controller.js';

const OWN = Object.freeze({ auth: true });
const READ = Object.freeze({ auth: true, scopes: [SCOPE.USERS_READ, SCOPE.USERS_MANAGE], apiKey: true });
const MANAGE = Object.freeze({ auth: true, scopes: [SCOPE.USERS_MANAGE], apiKey: true });

function readProfileFiles(uploadConfig) {
  return freezeDeep({
    fields: {
      avatar: { maxSize: uploadConfig.avatarMaxSize, mime: [...IMAGE_INPUT_TYPES], image: IMAGE_PROFILE.AVATAR },
    },
  });
}

function useEmailRoutes(fastify) {
  const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

  fastify.get('/me/email/code', { schema: controller.getEmailCodeSchema, security: OWN }, controller.getEmailCode);
  fastify.post('/me/email/code', { schema: controller.postEmailCodeSchema, security: { auth: true, rateLimit: contactCode } }, controller.postEmailCode);
  fastify.put('/me/email', { schema: controller.putEmailSchema, security: { auth: true, rateLimit: contactCheck } }, controller.putEmail);
}

function usePhoneRoutes(fastify) {
  const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

  fastify.get('/me/phone/code', { schema: controller.getPhoneCodeSchema, security: OWN }, controller.getPhoneCode);
  fastify.post('/me/phone/code', {
    schema: controller.postPhoneCodeSchema,
    security: { auth: true, rateLimit: contactCode, captcha: CAPTCHA_ACTION.PHONE_CODE },
  }, controller.postPhoneCode);
  fastify.put('/me/phone', { schema: controller.putPhoneSchema, security: { auth: true, rateLimit: contactCheck } }, controller.putPhone);
}

function useTelegramRoutes(fastify) {
  const { contactCode } = fastify.config.rateLimit.routes;

  fastify.post('/me/telegram/link', { schema: controller.postTelegramLinkSchema, security: { auth: true, rateLimit: contactCode } }, controller.postTelegramLink);
}

export default async function useUserRoutes(fastify) {
  assertVerificationConfig(fastify.config);
  assertNotificationConfig(fastify.config);

  fastify.get('/me', { schema: controller.getMeSchema, security: OWN }, controller.getMe);
  fastify.patch('/me', { schema: controller.patchMeSchema, security: OWN, files: readProfileFiles(fastify.config.upload) }, controller.patchMe);
  fastify.delete('/me', { schema: controller.deleteMeSchema, security: OWN }, controller.deleteMe);
  fastify.get('/', { schema: controller.getUsersSchema, security: READ }, controller.getUsers);
  fastify.get('/:id', { schema: controller.getUserSchema, security: READ }, controller.getUser);
  fastify.patch('/:id', { schema: controller.patchUserSchema, security: MANAGE }, controller.patchUser);
  fastify.delete('/:id', { schema: controller.deleteUserSchema, security: MANAGE }, controller.deleteUser);
  fastify.post('/:id/block', { schema: controller.postBlockSchema, security: MANAGE }, controller.postBlock);
  fastify.post('/:id/unblock', { schema: controller.postUnblockSchema, security: MANAGE }, controller.postUnblock);

  fastify.delete('/me/phone', { schema: controller.deletePhoneSchema, security: OWN }, controller.deletePhone);
  fastify.delete('/me/telegram', { schema: controller.deleteTelegramSchema, security: OWN }, controller.deleteTelegram);

  if (findNotificationChannel(NOTIFICATION_CHANNEL.EMAIL).isEnabled(fastify.config)) {
    useEmailRoutes(fastify);
  }

  if (findNotificationChannel(NOTIFICATION_CHANNEL.SMS).isEnabled(fastify.config)) {
    usePhoneRoutes(fastify);
  }

  if (findNotificationChannel(NOTIFICATION_CHANNEL.TELEGRAM).isEnabled(fastify.config)) {
    useTelegramRoutes(fastify);
  }
}
