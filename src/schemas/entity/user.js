import { FILTER_OPERATOR, FILTER_TYPE } from '#enums/filter-type.js';
import { LOCALE } from '#enums/locale.js';
import { UNIQUE_INDEX } from '#enums/unique-index.js';
import { USER_STATUS } from '#enums/user-status.js';
import {
  dateTimeUtc,
  email,
  enumOf,
  nullable,
  personName,
  phone,
  timeZone,
  url,
  uuid,
} from '#schemas/common/field.js';
import { freezeDeep } from '#utils/object.js';
import { PERSON_NAME_MAX_LENGTH } from '#utils/person.js';
import { PHONE_E164_MAX_LENGTH } from '#utils/string.js';

const NAME_RULE = `one word of letters of any script, a hyphen or an apostrophe inside it, up to ${PERSON_NAME_MAX_LENGTH} characters`;

export const properties = freezeDeep({
  id: uuid('User id'),
  email: nullable(email('Email, in lower case')),
  emailVerifiedAt: nullable(dateTimeUtc('When the email was confirmed')),
  emailUndeliverableAt: nullable(dateTimeUtc('When the mail server refused the confirmed email for good; null once a delivery or a confirmation by code succeeds. Mail still goes there meanwhile')),
  phone: nullable(phone('Phone in E.164, such as +380671234567, confirmed by a code sent to it; null until one is confirmed', { maxLength: PHONE_E164_MAX_LENGTH })),
  phoneVerifiedAt: nullable(dateTimeUtc('When the phone was confirmed')),
  telegramLinkedAt: nullable(dateTimeUtc('When a deep link last linked a Telegram chat to the account; null without one')),
  telegramUndeliverableAt: nullable(dateTimeUtc('When the user blocked the bot in the linked chat; null once they unblock it or link a chat again. Nothing goes there meanwhile')),
  firstName: nullable(personName(`First name: ${NAME_RULE}`, { maxLength: 100 })),
  lastName: nullable(personName(`Last name: ${NAME_RULE}`, { maxLength: 100 })),
  locale: nullable(enumOf(Object.values(LOCALE), 'Language, one the notifications are written in; null until the user chooses one')),
  timezone: nullable(timeZone('IANA time zone of the moments the notifications name, such as Europe/Kyiv, kept as it was sent; null until the user chooses one')),
  isEmailMuted: { type: 'boolean', description: 'The notifications the user may silence skip email; security notices and codes still go' },
  isSmsMuted: { type: 'boolean', description: 'The notifications the user may silence skip SMS; security notices and codes still go' },
  isTelegramMuted: { type: 'boolean', description: 'The notifications the user may silence skip Telegram; security notices still go' },
  isPushMuted: { type: 'boolean', description: 'The notifications the user may silence skip push on every device; security notices still go' },
  avatarUrl: nullable(url('Address of the avatar, which never changes its content: a new avatar comes at a new address; null without one')),
  status: enumOf(Object.values(USER_STATUS), 'Status'),
  createdAt: dateTimeUtc('Created at'),
  updatedAt: dateTimeUtc('Updated at'),
});

export const filters = freezeDeep({
  firstName: { type: FILTER_TYPE.TEXT, label: 'First name' },
  status: {
    type: FILTER_TYPE.OPTIONS,
    label: 'Status',
    isMultiple: true,
    options: [
      { value: USER_STATUS.ACTIVE, label: 'Active' },
      { value: USER_STATUS.BLOCKED, label: 'Blocked' },
    ],
  },
  createdAt: { type: FILTER_TYPE.DATETIME, label: 'Created', operator: FILTER_OPERATOR.RANGE },
});

export const sort = freezeDeep([
  {
    value: 'newest',
    label: 'Newest first',
    orderBy: 'created_at DESC, id DESC',
    isDefault: true,
  },
  { value: 'name', label: 'Name A-Z', orderBy: 'first_name ASC, id ASC' },
]);

// The index of the database -> the field of the API that a duplicate is reported on.
export const unique = freezeDeep({
  [UNIQUE_INDEX.USERS_EMAIL]: 'email',
});

export const example = freezeDeep({
  id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b',
  email: 'anna@example.com',
  emailVerifiedAt: '2026-11-19T10:00:00.000Z',
  emailUndeliverableAt: null,
  phone: '+380671234567',
  phoneVerifiedAt: '2026-11-19T10:05:00.000Z',
  telegramLinkedAt: '2026-11-19T10:10:00.000Z',
  telegramUndeliverableAt: null,
  firstName: 'Anna',
  lastName: 'Kovalenko',
  locale: 'uk',
  timezone: 'Europe/Kyiv',
  isEmailMuted: false,
  isSmsMuted: true,
  isTelegramMuted: false,
  isPushMuted: false,
  avatarUrl: 'https://api.example.com/upload/019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2d.webp',
  status: USER_STATUS.ACTIVE,
  createdAt: '2026-11-19T10:00:00.000Z',
  updatedAt: '2026-11-19T10:00:00.000Z',
});
