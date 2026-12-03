import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import { JOB } from '#enums/job.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const SLOT = new Date('2026-11-30T03:10:00.000Z');

// Two rows a run: of the three old rows of a table the first run leaves one, which the next run takes.
const SETTINGS = Object.freeze({ batchSize: 2, maxBatches: 1, keepFor: '1d' });
const OLD_DAYS = 2;
const OLD_ROWS = 3;
const ALL_ROWS = OLD_ROWS + 1;

const TABLES = Object.freeze({
  [JOB.SESSION_CLEANUP]: 'sessions',
  [JOB.NOTIFICATION_CLEANUP]: 'notifications',
  [JOB.TASK_CLEANUP]: 'tasks',
  [JOB.JOB_RUN_CLEANUP]: 'job_runs',
  [JOB.VERIFICATION_CODE_CLEANUP]: 'verification_codes',
  [JOB.SIGN_IN_CODE_CLEANUP]: 'sign_in_codes',
});

// The old rows of a table and one of now, each in its final status and dated as its cleanup reads its age: when a
// session expires, when an outbox row was written final, which slot a run was for, when a code was sent, when a code of
// a sign-in expires.
const AGE = `CURRENT_TIMESTAMP(3) - INTERVAL IF(seq <= ${OLD_ROWS}, ${OLD_DAYS}, 0) DAY`;
const FILL_SQL = Object.freeze({
  sessions: `
    INSERT INTO sessions (user_id, refresh_token_hash, expires_at)
    SELECT :userId, SHA2(CONCAT(:userId, seq), 256), ${AGE}
    FROM seq_1_to_${ALL_ROWS}
  `,
  notifications: `
    INSERT INTO notifications (user_id, channel, type, payload, status, next_attempt_at)
    SELECT :userId, 'email', 'user.welcome', '{}', 'sent', ${AGE}
    FROM seq_1_to_${ALL_ROWS}
  `,
  tasks: `
    INSERT INTO tasks (user_id, type, payload, status, next_attempt_at)
    SELECT :userId, 'user.provider_picture', '{}', 'done', ${AGE}
    FROM seq_1_to_${ALL_ROWS}
  `,
  job_runs: `
    INSERT INTO job_runs (job, slot, status, finished_at)
    SELECT 'outbox.stuck_check', ${AGE} - INTERVAL seq SECOND, 'done', CURRENT_TIMESTAMP(3)
    FROM seq_1_to_${ALL_ROWS}
  `,
  verification_codes: `
    INSERT INTO verification_codes (user_id, contact_type, address_hash, code_hash, expires_at, created_at)
    SELECT :userId, 'email', SHA2(seq, 256), SHA2(CONCAT(:userId, seq), 256), ${AGE}, ${AGE}
    FROM seq_1_to_${ALL_ROWS}
  `,
  sign_in_codes: `
    INSERT INTO sign_in_codes (user_id, code_hash, code_challenge, expires_at)
    SELECT :userId, SHA2(CONCAT(:userId, seq), 256), REPEAT('A', 43), ${AGE}
    FROM seq_1_to_${ALL_ROWS}
  `,
});

// A row of a type no worker knows, due an hour ago: longer than config.worker.stuckAfter.
const UNKNOWN_TYPE = 'user.unknown';
const STUCK_SQL = Object.freeze({
  notifications: `
    INSERT INTO notifications (id, user_id, channel, type, payload, next_attempt_at)
    VALUES (:id, :userId, 'email', '${UNKNOWN_TYPE}', '{}', CURRENT_TIMESTAMP(3) - INTERVAL 1 HOUR)
  `,
  tasks: `INSERT INTO tasks (id, type, payload, next_attempt_at) VALUES (:id, '${UNKNOWN_TYPE}', '{}', CURRENT_TIMESTAMP(3) - INTERVAL 1 HOUR)`,
});

// One mark of the dedupe of alerts lasts a millisecond.
const SHORT_DEDUPE = '0.001s';

const user = { id: null };

if (!testDb.skip) {
  before(async () => {
    await up();
    user.id = uuidv7();
    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: user.id });
  });

  beforeEach(() => mapSeries(Object.values(TABLES), (table) => testDb.readRows(`DELETE FROM ${table}`)));
}

function fillTables() {
  return mapSeries(Object.values(TABLES), (table) => testDb.readRows(FILL_SQL[table], { userId: user.id }));
}

async function countRows() {
  const counts = await mapSeries(Object.values(TABLES), async (table) => {
    const [{ total }] = await testDb.readRows(`SELECT COUNT(*) AS total FROM ${table}`);

    return [table, total];
  });

  return Object.fromEntries(counts);
}

function runJob(pool, name, settings = pool.config.schedule.jobs[name]) {
  return pool.run(() => JOB_HANDLERS[name].run({
    settings,
    slot: SLOT,
    signal: new AbortController().signal,
    cursor: null,
  }));
}

describe('JOB_HANDLERS: the cleanups of rows', { skip: testDb.skip }, () => {
  Object.entries(TABLES).forEach(([name, table]) => {
    test(`${name} deletes the rows of ${table} older than keepFor, a batch at a time up to its ceiling, and no row of another table`, async () => {
      await fillTables();

      const first = await runJob(testDb, name, SETTINGS);
      const second = await runJob(testDb, name, SETTINGS);

      assert.deepEqual([first, second], [{ count: 2, batches: 1, isCapped: true }, { count: 1, batches: 1, isCapped: false }]);
      assert.deepEqual(await countRows(), {
        ...Object.fromEntries(Object.values(TABLES).map((other) => [other, ALL_ROWS])),
        [table]: 1,
      });
    });
  });
});

describe('JOB_HANDLERS: the stuck check of the outbox', { skip: testDb.skip }, () => {
  test('alerts a queue whose oldest due row has waited longer than config.worker.stuckAfter, and counts every queue it finds so', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const pool = testDb.open({
      env: receiver.env.webhook,
      alert: { throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    }, t);

    assert.deepEqual(await runJob(pool, JOB.OUTBOX_STUCK_CHECK), { count: 0 });
    assert.deepEqual(receiver.requests, []);

    await testDb.readRows(STUCK_SQL.tasks, { id: uuidv7() });
    assert.deepEqual(await runJob(pool, JOB.OUTBOX_STUCK_CHECK), { count: 1 });

    const [alert] = receiver.requests;
    const error = readBlock(alert.body, 'Error');

    assert.deepEqual(readTitles(receiver), ['Task outbox is stuck']);
    assert.deepEqual(pick(error, ['table', 'status', 'type']), { table: 'tasks', status: 'pending', type: UNKNOWN_TYPE });
    assert.ok(error.waitedMs > 0);

    // The alerts of both queues fall into one window of the throttle: the count tells that both were checked.
    await testDb.readRows(STUCK_SQL.notifications, { id: uuidv7(), userId: user.id });
    assert.deepEqual(await runJob(pool, JOB.OUTBOX_STUCK_CHECK), { count: 2 });
  });
});
