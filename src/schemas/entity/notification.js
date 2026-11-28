import { FILTER_TYPE } from '#enums/filter-type.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import {
  dateTimeUtc,
  enumOf,
  nullable,
  uuid,
} from '#schemas/common/field.js';
import { freezeDeep } from '#utils/object.js';

// What the API says of a notification of the web channel: the title, the text and the link are rendered from the
// payload in the language of the user at each read, and the payload itself is no field of it.
export const properties = freezeDeep({
  id: uuid('Notification id'),
  type: enumOf(Object.values(NOTIFICATION_TYPE), 'What the notification tells of'),
  title: { type: 'string', description: 'Title, in the language of the user' },
  body: { type: 'string', description: 'Text, in the language of the user' },
  url: nullable({ type: 'string', description: 'Path of the site the notification leads to; null when it leads nowhere' }),
  isRead: { type: 'boolean', description: 'Marked read by the user' },
  readAt: nullable(dateTimeUtc('When the user marked it read; null while it is unread')),
  createdAt: dateTimeUtc('When it was made'),
});

export const filters = freezeDeep({
  isRead: { type: FILTER_TYPE.BOOLEAN, label: 'Read', column: '(read_at IS NOT NULL)' },
});

export const sort = freezeDeep([
  {
    value: 'newest',
    label: 'Newest first',
    orderBy: 'created_at DESC, id DESC',
    isDefault: true,
  },
]);

export const example = freezeDeep({
  id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2e',
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  title: 'New sign-in method linked',
  body: 'Google was linked to your account. If it was not you, end the sessions you do not recognize.',
  url: '/settings/sessions',
  isRead: false,
  readAt: null,
  createdAt: '2026-11-28T10:15:00.000Z',
});
