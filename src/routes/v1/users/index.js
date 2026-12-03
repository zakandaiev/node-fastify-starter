import { IMAGE_INPUT_TYPES } from '#core/image/profile.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { assertNotificationConfig } from '#core/notification/providers/index.js';
import { assertVerificationConfig } from '#core/verification/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { SCOPE } from '#enums/scope.js';
import { freezeDeep } from '#utils/object.js';
import {
  deleteMe,
  deleteMeSchema,
  deletePhone,
  deletePhoneSchema,
  deleteTelegram,
  deleteTelegramSchema,
  deleteUser,
  deleteUserSchema,
  getEmailCode,
  getEmailCodeSchema,
  getMe,
  getMeSchema,
  getPhoneCode,
  getPhoneCodeSchema,
  getUser,
  getUserSchema,
  getUsers,
  getUsersSchema,
  patchMe,
  patchMeSchema,
  patchUser,
  patchUserSchema,
  postBlock,
  postBlockSchema,
  postEmailCode,
  postEmailCodeSchema,
  postPhoneCode,
  postPhoneCodeSchema,
  postTelegramLink,
  postTelegramLinkSchema,
  postUnblock,
  postUnblockSchema,
  putEmail,
  putEmailSchema,
  putPhone,
  putPhoneSchema,
} from './controller.js';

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

// A code goes by email: without the settings of the channel the routes are not there, and their 404 tells a frontend so.
function useEmailRoutes(fastify) {
  const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

  fastify.get('/me/email/code', { schema: getEmailCodeSchema, security: OWN }, getEmailCode);
  fastify.post('/me/email/code', { schema: postEmailCodeSchema, security: { auth: true, rateLimit: contactCode } }, postEmailCode);
  fastify.put('/me/email', { schema: putEmailSchema, security: { auth: true, rateLimit: contactCheck } }, putEmail);
}

// As those of the email, by SMS. The removal stays without the channel: a stored number must not outlive the user's wish.
// Every SMS is paid for and an account costs nothing: a code goes with a captcha too.
function usePhoneRoutes(fastify) {
  const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

  fastify.get('/me/phone/code', { schema: getPhoneCodeSchema, security: OWN }, getPhoneCode);
  fastify.post('/me/phone/code', {
    schema: postPhoneCodeSchema,
    security: { auth: true, rateLimit: contactCode, captcha: CAPTCHA_ACTION.PHONE_CODE },
  }, postPhoneCode);
  fastify.put('/me/phone', { schema: putPhoneSchema, security: { auth: true, rateLimit: contactCheck } }, putPhone);
}

// A chat is linked through the bot, as a number through SMS: the unlink stays without it.
function useTelegramRoutes(fastify) {
  const { contactCode } = fastify.config.rateLimit.routes;

  fastify.post('/me/telegram/link', { schema: postTelegramLinkSchema, security: { auth: true, rateLimit: contactCode } }, postTelegramLink);
}

export default async function useUserRoutes(fastify) {
  assertVerificationConfig(fastify.config);
  assertNotificationConfig(fastify.config);

  fastify.get('/me', { schema: getMeSchema, security: OWN }, getMe);
  fastify.patch('/me', { schema: patchMeSchema, security: OWN, files: readProfileFiles(fastify.config.upload) }, patchMe);
  fastify.delete('/me', { schema: deleteMeSchema, security: OWN }, deleteMe);
  fastify.get('/', { schema: getUsersSchema, security: READ }, getUsers);
  fastify.get('/:id', { schema: getUserSchema, security: READ }, getUser);
  fastify.patch('/:id', { schema: patchUserSchema, security: MANAGE }, patchUser);
  fastify.delete('/:id', { schema: deleteUserSchema, security: MANAGE }, deleteUser);
  fastify.post('/:id/block', { schema: postBlockSchema, security: MANAGE }, postBlock);
  fastify.post('/:id/unblock', { schema: postUnblockSchema, security: MANAGE }, postUnblock);

  fastify.delete('/me/phone', { schema: deletePhoneSchema, security: OWN }, deletePhone);
  fastify.delete('/me/telegram', { schema: deleteTelegramSchema, security: OWN }, deleteTelegram);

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
