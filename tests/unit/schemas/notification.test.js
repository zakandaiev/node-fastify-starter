import { buildFilter } from '#core/db/filter.js';
import { buildSort } from '#core/db/sort.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
  example,
  filters,
  properties,
  sort,
} = notificationSchema;

const FIELDS = Object.freeze(['id', 'type', 'title', 'body', 'url', 'isRead', 'readAt', 'createdAt']);

// The columns of the outbox and of the delivery: the API tells none of them.
const UNTOLD = Object.freeze(['userId', 'channel', 'payload', 'dedupKey', 'status', 'attempts', 'nextAttemptAt', 'claimToken', 'sentAt', 'lastError', 'updatedAt']);

describe('the entity schema of a notification', () => {
  test('is frozen to its leaves', () => {
    assert.deepEqual([properties, filters, sort, example].map((part) => isDeepFrozen(part)), [true, true, true, true]);
  });

  test('exports its fields, a filter, an order and an example, and no index to report a duplicate by', () => {
    assert.deepEqual(Object.keys(notificationSchema), ['example', 'filters', 'properties', 'sort']);
  });

  test('has the fields of a message of the web channel, and none for the payload, the dedup key or another column of the outbox', () => {
    assert.deepEqual(Object.keys(properties), FIELDS);
    assert.deepEqual(UNTOLD.filter((field) => Object.hasOwn(properties, field)), []);
    assert.deepEqual(Object.keys(example), FIELDS);
  });

  test('names the types of the code, a link that may be none and a moment of reading that is none while it is unread', () => {
    assert.deepEqual(pick(properties.type, ['type', 'enum']), { type: 'string', enum: Object.values(NOTIFICATION_TYPE) });
    assert.deepEqual([properties.url.type, properties.readAt.type, properties.createdAt.type], [['string', 'null'], ['string', 'null'], 'string']);
    assert.deepEqual([properties.isRead.type, properties.title.type, properties.body.type], ['boolean', 'string', 'string']);
  });

  test('filters by read_at, a row being read once it has one, and orders the newest first, the later id first of two made at one moment', () => {
    assert.deepEqual(pick(buildFilter(notificationSchema, { isRead: true }), ['condition', 'binding']), {
      condition: '(read_at IS NOT NULL) = :filter_isRead',
      binding: { filter_isRead: true },
    });
    assert.equal(buildFilter(notificationSchema, {}).condition, null);
    assert.deepEqual(buildSort(notificationSchema, {}), {
      orderBy: 'created_at DESC, id DESC',
      sort: [{
        label: 'Newest first',
        value: 'newest',
        isChecked: true,
        isDefault: true,
      }],
    });
  });
});
