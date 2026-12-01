import { readStructure } from '#core/db/structure.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertFitsVarchar, bindMigrator, readCheckedValues } from '#root/tests/helper/migration.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const { SENT, DONE, ...SHARED_STATUSES } = OUTBOX_STATUS;

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

describe('the enums of the outbox', { skip: testDb.skip }, () => {
  let tables = null;

  before(async () => {
    await up();
    ({ tables } = await testDb.run(() => readStructure(testDb.name)));
  });

  test('OUTBOX_STATUS names exactly the statuses the checks of the migrations take: a notification ends sent and never done, a task done and never sent', () => {
    const shared = Object.values(SHARED_STATUSES);

    assert.deepEqual(readCheckedValues(tables[TABLE.NOTIFICATIONS].checks.status), [...shared, SENT].toSorted());
    assert.deepEqual(readCheckedValues(tables[TABLE.TASKS].checks.status), [...shared, DONE].toSorted());
  });

  test('every type of a notification and of a task, every channel, every provider and every status fits its column, as the migrations create it', () => {
    const notifications = tables[TABLE.NOTIFICATIONS].columns;
    const tasks = tables[TABLE.TASKS].columns;

    assertFitsVarchar(Object.values(NOTIFICATION_TYPE), notifications.type);
    assertFitsVarchar(Object.values(NOTIFICATION_CHANNEL), notifications.channel);
    assertFitsVarchar(Object.values(NOTIFICATION_PROVIDER), notifications.provider);
    assertFitsVarchar(Object.values(TASK_TYPE), tasks.type);
    assertFitsVarchar(Object.values(OUTBOX_STATUS), notifications.status);
    assertFitsVarchar(Object.values(OUTBOX_STATUS), tasks.status);
  });
});
