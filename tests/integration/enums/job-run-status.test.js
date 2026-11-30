import { readStructure } from '#core/db/structure.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { TABLE } from '#enums/table.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertFitsVarchar, bindMigrator, readCheckedValues } from '#root/tests/helper/migration.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

describe('the enums of the runs of a job', { skip: testDb.skip }, () => {
  let columns = null;
  let checks = null;

  before(async () => {
    await up();
    ({ columns, checks } = (await testDb.run(() => readStructure(testDb.name))).tables[TABLE.JOB_RUNS]);
  });

  test('JOB_RUN_STATUS names exactly the statuses the check of job_runs takes', () => {
    assert.deepEqual(readCheckedValues(checks.status), Object.values(JOB_RUN_STATUS).toSorted());
  });

  test('every job of JOB and every status fits its column, as the migrations create it', () => {
    assertFitsVarchar(Object.values(JOB), columns.job);
    assertFitsVarchar(Object.values(JOB_RUN_STATUS), columns.status);
  });
});
