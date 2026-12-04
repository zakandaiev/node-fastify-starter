import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { claimRows, deleteFinishedRows } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { inspect } from 'node:util';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;
const QUEUES = Object.freeze([NOTIFICATIONS, TASKS]);

const KEEP_FOR = '1d';
const LIMIT = 1000;
const HOUR_MS = convertStringToMs('1h');
const DAY_MS = convertStringToMs('1d');

// Most of a small table: a DELETE of so many ids reads the whole table unless it is told which index to take.
const FINISHED_ROWS = 40;
const PENDING_ROWS = 20;

// A statement that waits for the row the test holds fails in a second, not in the seconds of the tests.
const HURRIED_DB = Object.freeze({ lockWaitTimeout: '1s' });

const INSERT_SQL = Object.freeze({
  [NOTIFICATIONS.table]: `
    INSERT INTO notifications (id, user_id, channel, type, payload, status, next_attempt_at)
    VALUES (:id, :userId, 'email', 'user.welcome', '{}', :status, :nextAttemptAt)
  `,
  [TASKS.table]: `
    INSERT INTO tasks (id, user_id, type, payload, status, next_attempt_at)
    VALUES (:id, :userId, 'user.provider_picture', '{}', :status, :nextAttemptAt)
  `,
});
const SPREAD_SQL = Object.freeze({
  [NOTIFICATIONS.table]: `
    INSERT INTO notifications (user_id, channel, type, payload, status, next_attempt_at)
    SELECT :userId, 'email', 'user.welcome', '{}', :status, CURRENT_TIMESTAMP(3) - INTERVAL :days DAY
    FROM seq_1_to_${FINISHED_ROWS}
  `,
  [TASKS.table]: `
    INSERT INTO tasks (user_id, type, payload, status, next_attempt_at)
    SELECT :userId, 'user.provider_picture', '{}', :status, CURRENT_TIMESTAMP(3) - INTERVAL :days DAY
    FROM seq_1_to_${FINISHED_ROWS}
  `,
});

const CLAIM_FILTERS = Object.freeze({
  [NOTIFICATIONS.table]: Object.freeze({ types: [NOTIFICATION_TYPE.USER_WELCOME], channels: [NOTIFICATION_CHANNEL.EMAIL] }),
  [TASKS.table]: Object.freeze({ types: [TASK_TYPE.USER_PROVIDER_PICTURE] }),
});
const CLAIM_LIMIT = 10;

const REFUSAL = Object.freeze({
  QUEUE: 'deleteFinishedRows(queue, { keepFor, limit }) requires a queue of OUTBOX_QUEUE',
  KEEP_FOR: 'deleteFinishedRows(queue, { keepFor, limit }) requires keepFor to be a positive duration, such as "30d"',
  LIMIT: 'deleteFinishedRows(queue, { keepFor, limit }) requires limit to be a positive integer',
});
const LEVEL_REFUSAL = /cannot change the level of the transaction it is nested in/;

const user = { id: null };

if (!testDb.skip) {
  before(async () => {
    await up();
    user.id = uuidv7();
    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: user.id });
  });

  beforeEach(() => testDb.run(async () => {
    await testDb.db.query('DELETE FROM notifications');
    await testDb.db.query('DELETE FROM tasks');
  }));
}

// The moments are counted from the clock of the database, as the cleanup counts them.
async function readDbNowMs() {
  return (await testDb.run(() => now())).getTime();
}

async function insertRow(queue, { status, nextAttemptAt }) {
  const id = uuidv7();

  await testDb.readRows(INSERT_SQL[queue.table], {
    id,
    userId: user.id,
    status,
    nextAttemptAt,
  });

  return id;
}

async function readIds(queue) {
  const rows = await testDb.readRows(`SELECT id FROM ${queue.table} ORDER BY id`);

  return rows.map((row) => row.id);
}

function cleanUp(queue, limit = LIMIT, pool = testDb) {
  return pool.run(() => deleteFinishedRows(queue, { keepFor: KEEP_FOR, limit }));
}

QUEUES.forEach((queue) => {
  const { successStatus } = queue;
  const {
    PENDING, PROCESSING, FAILED, CANCELLED,
  } = OUTBOX_STATUS;

  describe(`deleteFinishedRows of the ${queue.table}`, { skip: testDb.skip }, () => {
    test(`deletes the rows ${successStatus}, failed or cancelled longer than keepFor ago, and keeps those finished lately and every pending and processing row however old`, async () => {
      const nowMs = await readDbNowMs();
      const old = new Date(nowMs - 2 * DAY_MS);
      const late = new Date(nowMs - HOUR_MS);

      await mapSeries([successStatus, FAILED, CANCELLED], (status) => insertRow(queue, { status, nextAttemptAt: old }));

      const kept = await mapSeries([
        { status: PENDING, nextAttemptAt: old },
        { status: PROCESSING, nextAttemptAt: old },
        { status: successStatus, nextAttemptAt: late },
        { status: FAILED, nextAttemptAt: late },
        { status: CANCELLED, nextAttemptAt: late },
      ], (row) => insertRow(queue, row));

      assert.equal(await cleanUp(queue), 3);
      assert.deepEqual(await readIds(queue), kept.toSorted());
      assert.equal(await cleanUp(queue), 0);
    });

    test(`fills the limit one status after another, ${successStatus} first, then failed, then cancelled, the oldest first in each`, async () => {
      const nowMs = await readDbNowMs();

      function daysAgo(days) {
        return new Date(nowMs - days * DAY_MS);
      }

      const [, , failed, , cancelled, oldestCancelled] = await mapSeries([
        { status: successStatus, nextAttemptAt: daysAgo(4) },
        { status: successStatus, nextAttemptAt: daysAgo(5) },
        { status: FAILED, nextAttemptAt: daysAgo(3) },
        { status: FAILED, nextAttemptAt: daysAgo(6) },
        { status: CANCELLED, nextAttemptAt: daysAgo(2) },
        { status: CANCELLED, nextAttemptAt: daysAgo(7) },
      ], (row) => insertRow(queue, row));
      const steps = await mapSeries([3, 1, 1, 3, 3], async (limit) => ({ count: await cleanUp(queue, limit), left: await readIds(queue) }));

      assert.deepEqual(steps, [
        { count: 3, left: [failed, cancelled, oldestCancelled].toSorted() },
        { count: 1, left: [cancelled, oldestCancelled].toSorted() },
        { count: 1, left: [cancelled] },
        { count: 1, left: [] },
        { count: 0, left: [] },
      ]);
    });

    test('passes over a finished row another transaction holds, and waits for no pending row a claim holds: the rest go, and the held one once it is let go', async (t) => {
      const hurried = testDb.open({ db: HURRIED_DB }, t);
      const nowMs = await readDbNowMs();
      const held = await insertRow(queue, { status: successStatus, nextAttemptAt: new Date(nowMs - 2 * DAY_MS) });
      const claimed = await insertRow(queue, { status: PENDING, nextAttemptAt: new Date(nowMs - DAY_MS) });
      const keeper = await testDb.openKeeper(t);

      await testDb.readRows(SPREAD_SQL[queue.table], { userId: user.id, status: FAILED, days: 2 });
      await mapSeries(Array.from({ length: PENDING_ROWS }), () => insertRow(queue, { status: PENDING, nextAttemptAt: new Date(nowMs) }));
      await testDb.readRows(`ANALYZE TABLE ${queue.table}`);
      await keeper.holdRow(queue.table, held);
      await keeper.query(`SELECT id FROM ${queue.table} WHERE id = ? FOR UPDATE`, [claimed]);

      const outcome = await Promise.allSettled([cleanUp(queue, LIMIT, hurried)]);

      assert.deepEqual(outcome.map(({ status, value, reason }) => value ?? `${status}: ${inspect(reason)}`), [FINISHED_ROWS]);
      assert.ok((await readIds(queue)).includes(held));

      await keeper.release();

      assert.equal(await cleanUp(queue, LIMIT, hurried), 1);
      assert.equal((await readIds(queue)).length, PENDING_ROWS + 1);
    });

    test('holds none of the rows it keeps: a claim beside a cleanup not yet committed takes the oldest due row', async (t) => {
      const other = testDb.open({ db: HURRIED_DB }, t);
      const due = await insertRow(queue, { status: PENDING, nextAttemptAt: new Date(await readDbNowMs() - HOUR_MS) });
      const cleaned = Promise.withResolvers();
      const finished = Promise.withResolvers();
      const holding = testDb.run(() => withTransaction(async () => {
        cleaned.resolve(await deleteFinishedRows(queue, { keepFor: KEEP_FOR, limit: LIMIT }));
        await finished.promise;
      }, { isolation: ISOLATION_LEVEL.READ_COMMITTED }));

      await Promise.race([cleaned.promise, holding]);

      const claimed = await other.run(() => claimRows(queue, { filter: CLAIM_FILTERS[queue.table], limit: CLAIM_LIMIT }));

      finished.resolve();
      await holding;

      assert.deepEqual(claimed.rows.map((row) => row.id), [due]);
    });
  });
});

describe('deleteFinishedRows', { skip: testDb.skip }, () => {
  test('refuses a queue that is not of OUTBOX_QUEUE, a keepFor that is not a positive duration and a limit that is not a positive integer, and deletes nothing', async () => {
    const nowMs = await readDbNowMs();
    const id = await insertRow(NOTIFICATIONS, { status: OUTBOX_STATUS.SENT, nextAttemptAt: new Date(nowMs - 2 * DAY_MS) });
    const calls = [
      ...[undefined, null, { ...NOTIFICATIONS }, 'notifications'].map((queue) => [queue, { keepFor: KEEP_FOR, limit: LIMIT }, REFUSAL.QUEUE]),
      ...[undefined, null, '', '30', 30, '0s', '-1d', '1x'].map((keepFor) => [NOTIFICATIONS, { keepFor, limit: LIMIT }, REFUSAL.KEEP_FOR]),
      ...[undefined, null, 0, -1, 1.5, '2', Number.NaN, Infinity].map((limit) => [NOTIFICATIONS, { keepFor: KEEP_FOR, limit }, REFUSAL.LIMIT]),
    ];

    await Promise.all(calls.map(([queue, options, message]) => assert.rejects(
      testDb.run(() => deleteFinishedRows(queue, options)),
      { name: 'TypeError', message },
    )));
    await assert.rejects(testDb.run(() => deleteFinishedRows(NOTIFICATIONS)), { name: 'TypeError', message: REFUSAL.KEEP_FOR });
    assert.deepEqual(await readIds(NOTIFICATIONS), [id]);
  });

  test('is refused by a transaction of another level around it, the default one too', async () => {
    const nowMs = await readDbNowMs();
    const id = await insertRow(TASKS, { status: OUTBOX_STATUS.DONE, nextAttemptAt: new Date(nowMs - 2 * DAY_MS) });
    const levels = [undefined, ISOLATION_LEVEL.REPEATABLE_READ, ISOLATION_LEVEL.SERIALIZABLE];

    await mapSeries(levels, (isolation) => assert.rejects(
      testDb.run(() => withTransaction(() => deleteFinishedRows(TASKS, { keepFor: KEEP_FOR, limit: LIMIT }), { isolation })),
      { name: 'TypeError', message: LEVEL_REFUSAL },
    ));
    assert.deepEqual(await readIds(TASKS), [id]);
  });
});
