import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { endAuthCookies } from '#core/auth/cookie.js';
import { createSchema } from '#core/schema/create-schema.js';
import { MUTED_FIELDS } from '#core/notification/recipient.js';
import { commitUploadedFiles } from '#core/upload/index.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { createTelegramLink, removeTelegram } from '#modules/users/telegram.service.js';
import { USER_FIELDS, USER_LIST_FIELDS } from '#modules/users/users.repository.js';
import {
  blockUser,
  confirmEmail,
  confirmPhone,
  listUsers,
  readEmailCode,
  readOwnProfile,
  readPhoneCode,
  readUser,
  removeOwnAccount,
  removePhone,
  removeUser,
  sendEmailCode,
  sendPhoneCode,
  unblockUser,
  updateOwnProfile,
  updateUser,
} from '#modules/users/users.service.js';
import {
  enumOf,
  omitFields,
  phone,
  text,
  url,
  withoutNull,
} from '#schemas/common/field.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as userSchema from '#schemas/entity/user.js';
import { freezeDeep, omit } from '#utils/object.js';

const TAGS = Object.freeze(['Users']);

// The fields of a code that confirms a contact, the same for each kind of contact.
function codeProperties(contact) {
  return {
    code: {
      ...text(`The code of the ${contact}, ${VERIFICATION_CODE_LENGTH} digits`, { minLength: VERIFICATION_CODE_LENGTH, maxLength: VERIFICATION_CODE_LENGTH }),
      pattern: `^[0-9]{${VERIFICATION_CODE_LENGTH}}$`,
    },
    expiresIn: { type: 'integer', minimum: 0, description: 'Seconds the code may still be typed for' },
    resendIn: { type: 'integer', minimum: 0, description: 'Seconds until another code may be sent' },
    attemptsLeft: { type: 'integer', minimum: 0, description: 'Wrong codes the code still takes; at 0 it is used up' },
  };
}

const CODE_EXAMPLE = Object.freeze({
  code: '012345',
  expiresIn: 600,
  resendIn: 60,
  attemptsLeft: 3,
});

// The confirmation of an email by a code: the address is never null here, as the email of a user may be.
const emailCode = freezeDeep({
  properties: {
    email: withoutNull(userSchema.properties.email),
    ...codeProperties('email'),
    delivery: enumOf(Object.values(DELIVERY_STATE), 'The email of the code: pending, sent (the mail server took it) or undeliverable (refused for good: check the address); delivered is for SMS alone'),
  },
  example: {
    email: 'anna@example.com',
    ...CODE_EXAMPLE,
    delivery: DELIVERY_STATE.SENT,
  },
});

// The user a confirmation leaves, whose email is never null: it is the field of emailCode.
const confirmedUser = freezeDeep({
  properties: omitFields(userSchema.properties, ['email']),
  example: omit(userSchema.example, ['email']),
});

// The confirmation of a phone by a code: the number is typed as people write it, with its "+", and stored in E.164.
const phoneCode = freezeDeep({
  properties: {
    phone: phone('An international number with its "+", such as +380001234567; spaces, dots, hyphens and brackets are taken. A user carries it in E.164, as it is stored'),
    ...codeProperties('phone'),
    delivery: enumOf(Object.values(DELIVERY_STATE), 'The SMS of the code: pending, sent (a provider took it), delivered (the provider reported it reached the phone) or undeliverable (refused, or reported not delivered: check the number)'),
  },
  example: {
    phone: '+380001234567',
    ...CODE_EXAMPLE,
    delivery: DELIVERY_STATE.DELIVERED,
  },
});

// The user a confirmation of a phone leaves, whose phone is never null: it is the field of phoneCode.
const phoneConfirmedUser = freezeDeep({
  properties: omitFields(userSchema.properties, ['phone']),
  example: omit(userSchema.example, ['phone']),
});

const telegramLink = freezeDeep({
  properties: {
    url: url('The deep link of the bot: Start in the chat it opens in Telegram links that chat to the account'),
    expiresIn: { type: 'integer', minimum: 0, description: 'Seconds the link may still be opened for' },
  },
  example: {
    url: 'https://t.me/AcmeNoticesBot?start=Hq3kT0vYp9XcL2mN8bR5sW1aZ7eU4iO6gJdFqPxKyCw',
    expiresIn: 600,
  },
});

const EMAIL_CODE_RULE = `A code of ${VERIFICATION_CODE_LENGTH} digits goes to the address and confirms it until it expires; a new code ends the one before it. These routes are there only while the server sends email`;

const PHONE_CODE_RULE = `A code of ${VERIFICATION_CODE_LENGTH} digits goes to the number by SMS and confirms it until it expires; a new code ends the one before it. These routes are there only while the server sends SMS`;

const MANAGED_BODY_FIELDS = Object.freeze(['email', 'firstName', 'lastName']);
const PROFILE_BODY_FIELDS = Object.freeze(['firstName', 'lastName', 'locale', 'timezone', ...MUTED_FIELDS]);

const MANAGER_RULE = 'Only one who holds users:manage and every scope the user holds, full access too, may change, block, unblock or delete them; one whose email is on the admin list of the server, or whose confirmed sign-in identity holds such an address while the user has none, counts as holding full access. The database judges what one holds, the token does not. Nobody does it to themselves here: one\'s own account has the routes of /me';
const ADMIN_GROUP_RULE = 'The last active member of a group of the system with full access stays: 409 GROUP_PROTECTED';

export async function getUsers(request, reply) {
  return reply.list(await listUsers(request.query));
}

export const getUsersSchema = createSchema(userSchema, paginationSchema)
  .meta({ tags: TAGS, summary: 'List the users' })
  .query(['firstName', 'status', 'createdAt', 'sort', 'limit', 'offset'])
  .response(HTTP_STATUS.OK, { data: [...USER_LIST_FIELDS], format: 'array' })
  .defaultResponses()
  .build();

export async function getUser(request, reply) {
  return reply.ok(await readUser(request.params.id));
}

export const getUserSchema = createSchema(userSchema)
  .meta({ tags: TAGS, summary: 'Get a user' })
  .params(['id'])
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .defaultResponses()
  .build();

export async function patchUser(request, reply) {
  return reply.ok(await updateUser({
    id: request.params.id,
    input: request.body,
    actorId: request.user.id,
    request,
  }));
}

export const patchUserSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Change a user',
    description: `${MANAGER_RULE}. The user is judged as they are and as the change leaves them: an email of the admin list, or null over a confirmed identity that holds one, needs full access too. A new email counts as confirmed by the manager who sets it: a sign-in through a provider that confirms the same address signs into this user, except an address of the admin list, which only a provider confirms. One another user holds answers 422 on email`,
  })
  .params(['id'])
  .body([...MANAGED_BODY_FIELDS], { isPatch: true })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NO_CHANGES] })
  .defaultResponses()
  .build();

export async function deleteUser(request, reply) {
  await removeUser({ id: request.params.id, actorId: request.user.id, request });

  return reply.noContent();
}

export const deleteUserSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Delete a user',
    description: `${MANAGER_RULE}. ${ADMIN_GROUP_RULE}. The user goes with their sign-in identities, memberships and sessions, and the file of their avatar once the deletion is committed. A deletion is no ban: the person may sign in again as a new user, a block keeps them out`,
  })
  .params(['id'])
  .response(HTTP_STATUS.NO_CONTENT)
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.GROUP_PROTECTED] })
  .defaultResponses()
  .build();

export async function postBlock(request, reply) {
  return reply.ok(await blockUser({ id: request.params.id, actorId: request.user.id, request }));
}

export const postBlockSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Block a user',
    description: `${MANAGER_RULE}. ${ADMIN_GROUP_RULE}. Every session of the user ends at once, and a blocked user cannot sign in; one who is blocked already is answered as they are`,
  })
  .params(['id'])
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.GROUP_PROTECTED] })
  .defaultResponses()
  .build();

export async function postUnblock(request, reply) {
  return reply.ok(await unblockUser({ id: request.params.id, actorId: request.user.id, request }));
}

export const postUnblockSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Unblock a user',
    description: `${MANAGER_RULE}. One who is active is answered as they are`,
  })
  .params(['id'])
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .defaultResponses()
  .build();

export async function getMe(request, reply) {
  return reply.ok(await readOwnProfile(request.user.id));
}

export const getMeSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Get one\'s own profile',
    description: 'The id and the scopes of the session are GET /api/v1/auth/me',
  })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .defaultResponses()
  .build();

export async function patchMe(request, reply) {
  const user = await commitUploadedFiles(request, () => updateOwnProfile({
    userId: request.user.id,
    input: request.body,
    avatar: request.uploadedFiles?.avatar,
  }));

  return reply.ok(user);
}

export const patchMeSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Change one\'s own profile',
    description: 'The names, the language, the time zone, the switches of the channels and the avatar, as JSON or as multipart/form-data of the same fields. The language is one the notifications are written in; the time zone, a name of the IANA database such as Europe/Kyiv, is stored as it was sent, its old name Europe/Kiev too, and null clears either. isEmailMuted, isSmsMuted, isTelegramMuted and isPushMuted, true or false, silence on their channel the notifications a user may silence, such as the welcome; security notices and codes still go, and GET /api/v1/notifications/channels lists the channels that are on. The avatar is a file of the form, an image the server encodes again without its metadata; null removes it, as the text null of a form does, and a body without the field leaves it. The file a change replaces is removed once the change is committed. The email changes only by a code sent to it: POST /me/email/code, then PUT /me/email',
  })
  .body([...PROFILE_BODY_FIELDS], { isPatch: true })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NO_CHANGES] })
  .defaultResponses()
  .build();

export async function getEmailCode(request, reply) {
  return reply.ok(await readEmailCode(request.user.id));
}

export const getEmailCodeSchema = createSchema(emailCode)
  .meta({
    tags: TAGS,
    summary: 'Get the code sent to confirm an email',
    description: `${EMAIL_CODE_RULE}. The code that may be typed now: how long it lasts, when another may be sent, the wrong codes it still takes and what became of its email, which a page polls while it waits; without one 409 CODE_EXPIRED`,
  })
  .response(HTTP_STATUS.OK, { data: ['expiresIn', 'resendIn', 'attemptsLeft', 'delivery'] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_EXPIRED] })
  .defaultResponses()
  .build();

export async function postEmailCode(request, reply) {
  return reply.ok(await sendEmailCode({ userId: request.user.id, email: request.body.email }));
}

export const postEmailCodeSchema = createSchema(emailCode)
  .meta({
    tags: TAGS,
    summary: 'Send a code to confirm an email',
    description: `${EMAIL_CODE_RULE}. Nothing of the profile changes until the code is typed. One's own confirmed address that takes mail answers 409 NO_CHANGES. A new code waits a while after the last one that may still be typed, and a user and an address each take a few a day: 429 with Retry-After; resendIn tells the wait of the cooldown and of the user's own cap ahead, not that of the address. An address of another account gets its code too, and its confirmation answers 422`,
  })
  .body(['email'], { required: ['email'] })
  .response(HTTP_STATUS.OK, { data: ['expiresIn', 'resendIn'] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NO_CHANGES] })
  .defaultResponses()
  .build();

export async function putEmail(request, reply) {
  return reply.ok(await confirmEmail({
    userId: request.user.id,
    email: request.body.email,
    code: request.body.code,
    request,
  }));
}

export const putEmailSchema = createSchema(confirmedUser, emailCode)
  .meta({
    tags: TAGS,
    summary: 'Confirm an email by its code',
    description: `${EMAIL_CODE_RULE}. The address becomes the email of the user, confirmed, and loses its undeliverable mark; a provider that confirms it then signs into this user. A changed address is told in the inbox and a linked Telegram chat, and to the address it replaces while that one was confirmed and took mail. A wrong code is 409 CODE_INVALID with the attempts it still takes in data, at 0 used up; with no code that may be typed, 409 CODE_EXPIRED. Another account's address answers 422 on email, an address of the admin list that no sign-in identity of the user confirms 409 CONTACT_TAKEN, and the code stays live. Repeated after a lost answer, it answers with the user`,
  })
  .body(['email', 'code'], { required: ['email', 'code'] })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID, ERROR_CODE.CODE_EXPIRED, ERROR_CODE.CONTACT_TAKEN], data: ['attemptsLeft'] })
  .defaultResponses()
  .build();

export async function getPhoneCode(request, reply) {
  return reply.ok(await readPhoneCode(request.user.id));
}

export const getPhoneCodeSchema = createSchema(phoneCode)
  .meta({
    tags: TAGS,
    summary: 'Get the code sent to confirm a phone',
    description: `${PHONE_CODE_RULE}. The code that may be typed now: how long it lasts, when another may be sent, the wrong codes it still takes and what became of its SMS, which a page polls while it waits; without one 409 CODE_EXPIRED`,
  })
  .response(HTTP_STATUS.OK, { data: ['expiresIn', 'resendIn', 'attemptsLeft', 'delivery'] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_EXPIRED] })
  .defaultResponses()
  .build();

export async function postPhoneCode(request, reply) {
  return reply.ok(await sendPhoneCode({ userId: request.user.id, phone: request.body.phone }));
}

export const postPhoneCodeSchema = createSchema(phoneCode)
  .meta({
    tags: TAGS,
    summary: 'Send a code to confirm a phone',
    description: `${PHONE_CODE_RULE}. Nothing of the profile changes until the code is typed. One's own confirmed number answers 409 NO_CHANGES. A number of a country the server does not text, or one none of its providers reaches, answers 422 on phone with the operator callingCode and the calling codes it texts. A new code waits a while after the last one that may still be typed, a user and a number each take a few a day and all users together a cap of SMS: 429 with Retry-After; resendIn tells the wait of the cooldown and of the user's own cap ahead. Another account may hold the same number`,
  })
  .body(['phone'], { required: ['phone'] })
  .response(HTTP_STATUS.OK, { data: ['expiresIn', 'resendIn'] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NO_CHANGES] })
  .defaultResponses()
  .build();

export async function putPhone(request, reply) {
  return reply.ok(await confirmPhone({
    userId: request.user.id,
    phone: request.body.phone,
    code: request.body.code,
    request,
  }));
}

export const putPhoneSchema = createSchema(phoneConfirmedUser, phoneCode)
  .meta({
    tags: TAGS,
    summary: 'Confirm a phone by its code',
    description: `${PHONE_CODE_RULE}. The number becomes the phone of the user, confirmed: an address of the notifications alone, never of a sign-in. A wrong code is 409 CODE_INVALID with the attempts it still takes in data, at 0 used up; with no code that may be typed, 409 CODE_EXPIRED. Repeated after a lost answer, it answers with the user`,
  })
  .body(['phone', 'code'], { required: ['phone', 'code'] })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID, ERROR_CODE.CODE_EXPIRED], data: ['attemptsLeft'] })
  .defaultResponses()
  .build();

export async function deletePhone(request, reply) {
  await removePhone({ userId: request.user.id, request });

  return reply.noContent();
}

export const deletePhoneSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Remove the phone',
    description: 'The phone of the user is gone, and with it the SMS. 204 without a phone too; there whatever the server sends',
  })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();

export async function postTelegramLink(request, reply) {
  return reply.ok(await createTelegramLink(request.user.id));
}

export const postTelegramLinkSchema = createSchema(telegramLink)
  .meta({
    tags: TAGS,
    summary: 'Make a link that links a Telegram chat',
    description: 'A deep link to the bot of the server: once the user presses Start in the chat it opens, that chat gets the notices of the account, and the chat, the inbox and a confirmed email are told so; telegramLinkedAt of the user moves to that moment. It lasts expiresIn seconds and links one chat; a new link ends the one before it. A chat linked already is replaced by the one the link links, and is told so unless it blocked the bot; opened in the chat linked already, the link is told in the chat alone. A chat linked to another account stays there, and the bot says so in the chat, as it does to a link past its end. There only while the server has a bot',
  })
  .response(HTTP_STATUS.OK, { data: ['url', 'expiresIn'] })
  .defaultResponses()
  .build();

export async function deleteTelegram(request, reply) {
  await removeTelegram({ userId: request.user.id, request });

  return reply.noContent();
}

export const deleteTelegramSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Unlink Telegram',
    description: 'The chat linked to the user is unlinked, with its mark of a blocked bot and a link not yet used, and with it the notices in Telegram; the inbox, a confirmed email and the chat itself, unless it blocked the bot, are told so. /stop sent to the bot in the chat unlinks it the same way. 204 without a chat too, which tells nobody; there whatever the server sends',
  })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();

// The cookies after the commit, as the last step: a deletion that failed leaves the session as it was.
export async function deleteMe(request, reply) {
  await removeOwnAccount({ userId: request.user.id, request });
  endAuthCookies(request, reply);

  return reply.noContent();
}

export const deleteMeSchema = createSchema(userSchema)
  .meta({
    tags: TAGS,
    summary: 'Delete one\'s own account',
    description: `${ADMIN_GROUP_RULE}. One transaction ends every session, deletes the user with their sign-in identities and memberships, and records the deletion; then the file of the avatar is removed, and the cookies of the session are cleared, unless the request came with a Bearer token`,
  })
  .response(HTTP_STATUS.NO_CONTENT)
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.GROUP_PROTECTED] })
  .defaultResponses()
  .build();
