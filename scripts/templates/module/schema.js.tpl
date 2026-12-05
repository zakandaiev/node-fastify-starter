import { FILTER_TYPE } from '#enums/filter-type.js';
import { dateTimeUtc, text, uuid } from '#schemas/common/field.js';
import { freezeDeep } from '#utils/object.js';

// The user a row belongs to is no field of it: the API never tells the rows of another user.
export const properties = freezeDeep({
  id: uuid('{{Noun}} id'),
  title: text('Title', { maxLength: 200 }),
  createdAt: dateTimeUtc('Created at'),
  updatedAt: dateTimeUtc('Updated at'),
});

export const filters = freezeDeep({
  title: { type: FILTER_TYPE.TEXT, label: 'Title' },
});

export const sort = freezeDeep([
  {
    value: 'newest',
    label: 'Newest first',
    orderBy: 'created_at DESC, id DESC',
    isDefault: true,
  },
  { value: 'title', label: 'Title A-Z', orderBy: 'title ASC, id ASC' },
]);

export const example = freezeDeep({
  id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a3a',
  title: 'The first {{noun}}',
  createdAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T10:15:00.000Z',
});
