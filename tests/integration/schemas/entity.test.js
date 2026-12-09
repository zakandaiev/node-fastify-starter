import { readStructure } from '#core/db/structure.js';
import { loadUniqueFields } from '#core/schema/unique.js';
import { createTestDb } from '#root/tests/helper/db.js';
import {
  assertDescribes,
  assertDescribesTable,
  assertUniqueIndexes,
  describeColumn,
} from '#root/tests/helper/entity.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { properties as apiKeyProperties } from '#schemas/entity/api-key.js';
import { properties as groupProperties } from '#schemas/entity/group.js';
import { properties as notificationProperties } from '#schemas/entity/notification.js';
import { properties as sessionProperties } from '#schemas/entity/session.js';
import { properties as userProperties } from '#schemas/entity/user.js';
import { camelToSnakeKey } from '#utils/case.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const SESSION_COMPUTED_FIELDS = Object.freeze(['isCurrent']);
const SESSION_UNTOLD_COLUMNS = Object.freeze(['user_id', 'refresh_token_hash', 'revoked_at', 'created_at', 'updated_at']);

const USER_COMPUTED_FIELDS = Object.freeze(['avatarUrl']);
const USER_UNTOLD_COLUMNS = Object.freeze(['telegram_chat_id', 'telegram_link_hash', 'telegram_link_expires_at', 'avatar_key']);

const GROUP_COMPUTED_FIELDS = Object.freeze(['scopes']);

const API_KEY_COMPUTED_FIELDS = Object.freeze(['scopes', 'key']);
const API_KEY_UNTOLD_COLUMNS = Object.freeze(['user_id', 'key_hash', 'updated_at']);

const NOTIFICATION_COMPUTED_FIELDS = Object.freeze(['title', 'body', 'url', 'isRead']);
const NOTIFICATION_UNTOLD_COLUMNS = Object.freeze([
  'user_id',
  'channel',
  'provider',
  'provider_message_id',
  'payload',
  'dedup_key',
  'status',
  'attempts',
  'next_attempt_at',
  'claim_token',
  'sent_at',
  'delivered_at',
  'undelivered_at',
  'last_error',
  'updated_at',
]);

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

describe('the entity schemas', { skip: testDb.skip }, () => {
  let tables;

  before(async () => {
    await up();

    ({ tables } = await testDb.run(() => readStructure(testDb.name)));
  });

  test('describe a user as the table users holds one: a property for every column, in its order, with its type, its NULL, its length and the values its check allows, the languages of the code each within the length of its column, but for the key of the avatar, told as the URL made of it, and the chat of Telegram and its deep link, told not at all', () => {
    const { users } = tables;

    assertDescribesTable(omit(userProperties, USER_COMPUTED_FIELDS), users, USER_UNTOLD_COLUMNS);
    assert.deepEqual(pick(userProperties.avatarUrl, ['type']), pick(describeColumn(users.columns.avatar_key, users.checks.avatar_key), ['type']));
  });

  test('describe a group as the table groups holds one, but for its scopes, which no column of it holds', () => {
    assertDescribes(omit(groupProperties, GROUP_COMPUTED_FIELDS), tables.groups);
  });

  test('describe a scope of a group as the column scope of group_scopes holds one: a text that is never NULL, each code of the catalog within its length', () => {
    const { group_scopes: groupScopes } = tables;
    const column = describeColumn(groupScopes.columns.scope, groupScopes.checks.scope);
    const { items } = groupProperties.scopes;

    assert.deepEqual(pick(items, ['type']), pick(column, ['type']));
    assert.deepEqual(items.enum.filter((code) => code.length > column.maxLength), []);
  });

  test('describe a session by the columns of the table sessions the API tells of: all but the user, the hash of the refresh token, the end and the timestamps', () => {
    const { sessions } = tables;
    const described = omit(sessionProperties, SESSION_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...SESSION_UNTOLD_COLUMNS].toSorted(), sessions.columnOrder.toSorted());
    assertDescribes(described, { ...sessions, columnOrder });
  });

  test('describe a notification by the columns of the table notifications the API tells of: its id, its type, each type of the code within the length of its column, and its moments; the message and the flag of read_at are rendered, and the columns of the outbox are none of its fields', () => {
    const { notifications } = tables;
    const described = omit(notificationProperties, NOTIFICATION_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...NOTIFICATION_UNTOLD_COLUMNS].toSorted(), notifications.columnOrder.toSorted());
    assertDescribes(described, { ...notifications, columnOrder });
  });

  test('describe an API key by the columns of the table api_keys the API tells of: all but the user, the hash of the key and updated_at; its scopes and the key itself are no columns of it', () => {
    const { api_keys: keys } = tables;
    const described = omit(apiKeyProperties, API_KEY_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...API_KEY_UNTOLD_COLUMNS].toSorted(), keys.columnOrder.toSorted());
    assertDescribes(described, { ...keys, columnOrder });
  });

  test('describe a scope of an API key as the column scope of api_key_scopes holds one: a text that is never NULL, each action of the catalog within its length', () => {
    const { api_key_scopes: keyScopes } = tables;
    const column = describeColumn(keyScopes.columns.scope, keyScopes.checks.scope);
    const { items } = apiKeyProperties.scopes;

    assert.deepEqual(pick(items, ['type']), pick(column, ['type']));
    assert.deepEqual(items.enum.filter((code) => code.length > column.maxLength), []);
  });

  test('name in unique, the map of every entity schema, the unique indexes of the tables their names tell, each on the column of the field a duplicate is reported on', async () => {
    assertUniqueIndexes(await loadUniqueFields(), tables);
  });
});
