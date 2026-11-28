import { readStructure } from '#core/db/structure.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const VARCHAR_REGEXP = /^varchar\((\d+)\)$/;
const LIST_CHECK_REGEXP = /^`\w+`(?: collate \w+)? in \((.+)\)$/;
const QUOTED_VALUE_REGEXP = /'([^']*)'/g;

const { SENT, DONE, ...SHARED_STATUSES } = OUTBOX_STATUS;

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

// A check of a column that lists its values reads as "`status` collate utf8mb4_nopad_bin in ('pending',...)".
function readCheckedValues(check) {
  const list = check && LIST_CHECK_REGEXP.exec(check.clause)?.[1];

  assert.ok(list, `No list of values in the check ${check?.clause}`);

  return [...list.matchAll(QUOTED_VALUE_REGEXP)].map(([, value]) => value).toSorted();
}

function readLength(column) {
  const length = VARCHAR_REGEXP.exec(column.type)?.[1];

  assert.ok(length, `The column is ${column.type}, not a varchar`);

  return Number(length);
}

function assertFit(values, column) {
  const length = readLength(column);

  values.forEach((value) => assert.ok(value.length <= length, `${value} does not fit varchar(${length})`));
}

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

  test('every type of a notification and of a task, every channel and every status fits its column, as the migrations create it', () => {
    const notifications = tables[TABLE.NOTIFICATIONS].columns;
    const tasks = tables[TABLE.TASKS].columns;

    assertFit(Object.values(NOTIFICATION_TYPE), notifications.type);
    assertFit(Object.values(NOTIFICATION_CHANNEL), notifications.channel);
    assertFit(Object.values(TASK_TYPE), tasks.type);
    assertFit(Object.values(OUTBOX_STATUS), notifications.status);
    assertFit(Object.values(OUTBOX_STATUS), tasks.status);
  });
});
