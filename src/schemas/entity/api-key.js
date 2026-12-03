import { SCOPE, SCOPE_ACTION_CODES } from '#enums/scope.js';
import {
  dateTimeUtc,
  enumOf,
  nullable,
  text,
  uuid,
} from '#schemas/common/field.js';
import { freezeDeep } from '#utils/object.js';

// What the API says of an API key: the hash of the key is no field of it, and the key itself is told once, by its creation.
export const properties = freezeDeep({
  id: uuid('API key id'),
  name: text('Name: which integration holds the key', { maxLength: 100 }),
  scopes: {
    type: 'array',
    items: enumOf(SCOPE_ACTION_CODES, 'Code of an action of the scope catalog'),
    uniqueItems: true,
    minItems: 1,
    maxItems: SCOPE_ACTION_CODES.length,
    description: 'What the key may do, as far as its user may do it at the time of a request: actions of the catalog, no wildcard and no full access',
  },
  key: { type: 'string', description: 'The key, sent as "Authorization: Bearer <key>": given once, in the answer of its creation, and never again' },
  lastUsedAt: nullable(dateTimeUtc('When a request last used the key, roughly: it is written once in a while; null until its first use')),
  createdAt: dateTimeUtc('Created at'),
});

export const example = freezeDeep({
  id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2e',
  name: 'Nightly import',
  scopes: [SCOPE.USERS_READ],
  key: 'nfs_7Hq2LmX9pR4vT1wZ8cK3nB6yD0fJ5gA2sE9uQ4rW7xY',
  lastUsedAt: null,
  createdAt: '2026-12-01T10:15:00.000Z',
});
