import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { endAuthCookies } from '#core/auth/cookie.js';
import { createSchema } from '#core/schema/create-schema.js';
import { commitUploadedFiles } from '#core/upload/index.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { USER_FIELDS, USER_LIST_FIELDS } from '#modules/users/users.repository.js';
import {
  blockUser,
  confirmEmail,
  listUsers,
  readEmailCode,
  readOwnProfile,
  readUser,
  removeOwnAccount,
  removeUser,
  sendEmailCode,
  unblockUser,
  updateOwnProfile,
  updateUser,
} from '#modules/users/users.service.js';
import {
  enumOf,
  omitFields,
  text,
  withoutNull,
} from '#schemas/common/field.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as userSchema from '#schemas/entity/user.js';
import { freezeDeep, omit } from '#utils/object.js';

const TAGS = Object.freeze(['Users']);

// The confirmation of an email by a code: the address is never null here, as the email of a user may be.
const emailCode = freezeDeep({
  properties: {
    email: withoutNull(userSchema.properties.email),
    code: {
      ...text(`The code of the email, ${VERIFICATION_CODE_LENGTH} digits`, { minLength: VERIFICATION_CODE_LENGTH, maxLength: VERIFICATION_CODE_LENGTH }),
      pattern: `^[0-9]{${VERIFICATION_CODE_LENGTH}}$`,
    },
    expiresIn: { type: 'integer', minimum: 0, description: 'Seconds the code may still be typed for' },
    resendIn: { type: 'integer', minimum: 0, description: 'Seconds until another code may be sent' },
    attemptsLeft: { type: 'integer', minimum: 0, description: 'Wrong codes the code still takes; at 0 it is used up' },
    delivery: enumOf(Object.values(DELIVERY_STATE), 'The email of the code: pending, sent (the mail server took it) or undeliverable (refused for good: check the address)'),
  },
  example: {
    email: 'anna@example.com',
    code: '012345',
    expiresIn: 600,
    resendIn: 60,
    attemptsLeft: 3,
    delivery: DELIVERY_STATE.SENT,
  },
});

// The user a confirmation leaves, whose email is never null: it is the field of emailCode.
const confirmedUser = freezeDeep({
  properties: omitFields(userSchema.properties, ['email']),
  example: omit(userSchema.example, ['email']),
});

const EMAIL_CODE_RULE = `A code of ${VERIFICATION_CODE_LENGTH} digits goes to the address and confirms it until it expires; a new code ends the one before it. These routes are there only while the server sends email`;

const MANAGED_BODY_FIELDS = Object.freeze(['email', 'firstName', 'lastName']);
const PROFILE_BODY_FIELDS = Object.freeze(['firstName', 'lastName', 'locale', 'timezone']);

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
    description: 'The names, the language, the time zone and the avatar, as JSON or as multipart/form-data of the same fields. The language is one the notifications are written in; the time zone, a name of the IANA database such as Europe/Kyiv, is stored as it was sent, its old name Europe/Kiev too, and null clears either. The avatar is a file of the form, an image the server encodes again without its metadata; null removes it, as the text null of a form does, and a body without the field leaves it. The file a change replaces is removed once the change is committed. The email changes only by a code sent to it: POST /me/email/code, then PUT /me/email',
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
    description: `${EMAIL_CODE_RULE}. The address becomes the email of the user, confirmed, and loses its undeliverable mark; a provider that confirms it then signs into this user. A changed address is told in the inbox, and to the address it replaces while that one was confirmed and took mail. A wrong code is 409 CODE_INVALID with the attempts it still takes in data, at 0 used up; with no code that may be typed, 409 CODE_EXPIRED. Another account's address answers 422 on email, an address of the admin list that no sign-in identity of the user confirms 409 CONTACT_TAKEN, and the code stays live. Repeated after a lost answer, it answers with the user`,
  })
  .body(['email', 'code'], { required: ['email', 'code'] })
  .response(HTTP_STATUS.OK, { data: [...USER_FIELDS] })
  .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID, ERROR_CODE.CODE_EXPIRED, ERROR_CODE.CONTACT_TAKEN], data: ['attemptsLeft'] })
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
