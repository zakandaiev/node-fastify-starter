import { IMAGE_INPUT_TYPES } from '#core/image/profile.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { assertVerificationConfig } from '#core/verification/index.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { SCOPE } from '#enums/scope.js';
import { freezeDeep } from '#utils/object.js';
import {
  deleteMe,
  deleteMeSchema,
  deleteUser,
  deleteUserSchema,
  getEmailCode,
  getEmailCodeSchema,
  getMe,
  getMeSchema,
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
  postUnblock,
  postUnblockSchema,
  putEmail,
  putEmailSchema,
} from './controller.js';

const OWN = Object.freeze({ auth: true });
const READ = Object.freeze({ auth: true, scopes: [SCOPE.USERS_READ, SCOPE.USERS_MANAGE] });
const MANAGE = Object.freeze({ auth: true, scopes: [SCOPE.USERS_MANAGE] });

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

export default async function useUserRoutes(fastify) {
  assertVerificationConfig(fastify.config);

  fastify.get('/me', { schema: getMeSchema, security: OWN }, getMe);
  fastify.patch('/me', { schema: patchMeSchema, security: OWN, files: readProfileFiles(fastify.config.upload) }, patchMe);
  fastify.delete('/me', { schema: deleteMeSchema, security: OWN }, deleteMe);
  fastify.get('/', { schema: getUsersSchema, security: READ }, getUsers);
  fastify.get('/:id', { schema: getUserSchema, security: READ }, getUser);
  fastify.patch('/:id', { schema: patchUserSchema, security: MANAGE }, patchUser);
  fastify.delete('/:id', { schema: deleteUserSchema, security: MANAGE }, deleteUser);
  fastify.post('/:id/block', { schema: postBlockSchema, security: MANAGE }, postBlock);
  fastify.post('/:id/unblock', { schema: postUnblockSchema, security: MANAGE }, postUnblock);

  if (findNotificationChannel(NOTIFICATION_CHANNEL.EMAIL).isEnabled(fastify.config)) {
    useEmailRoutes(fastify);
  }
}
