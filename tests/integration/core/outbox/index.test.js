import { findDbError } from '#core/db/error.js';
import { now } from '#core/db/index.js';
import { readStructure } from '#core/db/structure.js';
import { withTransaction } from '#core/db/transaction.js';
import {
  checkStuckOutbox,
  claimRows,
  completeRow,
  findStuckRow,
  insertOutboxRow,
  recoverRows,
  releaseRows,
  retryRow,
  WAKE_CHANNEL,
  wakeWorkers,
} from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { rejectionOf, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, convertStringToSeconds } from '#utils/date.js';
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
const testRedis = await createTestRedis();
const { up } = bindMigrator(testDb);

const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;

const TYPE = 'user.welcome';
const OTHER_TYPE = 'user.identity_linked';
const LEGACY_TYPE = 'user.legacy';
const TASK_TYPE = 'user.provider_picture';
const CHANNEL = 'email';
const OTHER_CHANNEL = 'web';
const FILTER = Object.freeze({ types: [TYPE], channels: [CHANNEL] });
const TASK_FILTER = Object.freeze({ types: [TASK_TYPE] });
const PAYLOAD = Object.freeze({ secret: '493201', name: 'Ada' });
const PUBLIC_PAYLOAD = Object.freeze({ name: 'Ada' });

const WORKER = Object.freeze({
  lease: '2m',
  backoff: ['1m', '5m'],
  backoffSpread: 0.2,
  maxAttempts: 3,
  stuckAfter: '15m',
});
const LEASE_MS = convertStringToMs(WORKER.lease);
const FIRST_STEP_MS = convertStringToMs(WORKER.backoff[0]);

// A row due now is written due this long ago; a moment past by more is past by any step back of the clock.
const { clockSkew } = createTestConfig().worker;
const SKEW_MS = convertStringToMs(clockSkew);
const ENDED_SECONDS = Math.ceil(convertStringToSeconds(clockSkew)) + 1;

// Below clockSkew: about as far as the clock of a database was seen to step back.
const CLOCK_STEP_SECONDS = 2;

// One mark of the dedupe of alerts lasts a millisecond: the tests of the file send the same alerts each.
const SHORT_DEDUPE = '0.001s';

// Between the statement that dates a row and the one that reads its age.
const AGE_SLACK_MS = 5000;

const MINUTE_SECONDS = 60;
const STRESS_ROWS = 30;
const STRESS_LIMIT = 4;
const STRESS_WORKERS = 3;

const HANG_TIMEOUT_MS = 15000;

const QUERY_VALUES_MESSAGE = 'Database query with its values';
const CLAIM_LOST_MESSAGE = 'An outbox row was taken from its claim before its outcome was recorded: a later attempt took it or it was cancelled, and a later attempt may repeat its work';

const pool = testDb.skip
  ? null
  : testDb.open({ worker: WORKER });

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

function toRow(overrides = {}) {
  return {
    userId: user.id,
    type: TYPE,
    channel: CHANNEL,
    payload: PAYLOAD,
    ...overrides,
  };
}

function insertNotifications(count, overrides = {}, target = pool) {
  return target.run(() => withTransaction(() => Promise.all(Array.from({ length: count }, () => insertOutboxRow(NOTIFICATIONS, toRow(overrides))))));
}

function insertTasks(count, overrides = {}) {
  return pool.run(() => withTransaction(() => Promise.all(Array.from({ length: count }, () => insertOutboxRow(TASKS, {
    type: TASK_TYPE,
    payload: { pictureUrl: 'https://example.com/a.png' },
    ...overrides,
  })))));
}

async function readRow(queue, id) {
  const [row] = await testDb.readRows(`SELECT * FROM ${queue.table} WHERE id = :id`, { id });

  return row;
}

function readRows(queue, ids) {
  return Promise.all(ids.map((id) => readRow(queue, id)));
}

function readDbNow() {
  return pool.run(() => now());
}

function claim(limit, filter = FILTER, target = pool) {
  return target.run(() => claimRows(NOTIFICATIONS, { filter, limit }));
}

// Due the given seconds ago by the clock of the database, one statement for each row.
function dateDue(queue, ids, seconds) {
  return Promise.all(ids.map((id, index) => testDb.readRows(
    `UPDATE ${queue.table} SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :seconds SECOND WHERE id = :id`,
    { id, seconds: seconds[index] },
  )));
}

// The oldest row first: due the more seconds ago the earlier it comes.
function staggerDue(queue, ids) {
  return dateDue(queue, ids, ids.map((id, index) => ENDED_SECONDS + ids.length - index));
}

// The rows as a claim reads them after the clock of the database has stepped back: due that much later.
function stepClockBack(queue, ids) {
  return testDb.readRows(
    `UPDATE ${queue.table} SET next_attempt_at = next_attempt_at + INTERVAL :seconds SECOND WHERE id IN (:ids)`,
    { ids, seconds: CLOCK_STEP_SECONDS },
  );
}

function setColumns(queue, ids, columns) {
  const assignments = Object.keys(columns).map((name) => `${name} = :${name}`).join(', ');

  return testDb.readRows(`UPDATE ${queue.table} SET ${assignments} WHERE id IN (:ids)`, { ...columns, ids });
}

function openAlerting(t, receiver, sections = {}) {
  return testDb.open({
    worker: WORKER,
    env: receiver.env.webhook,
    alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    ...sections,
  }, t);
}

function assertBetween(moment, from, to, what) {
  assert.ok(moment >= from && moment <= to, `${what}: ${moment?.toISOString()} is outside ${from.toISOString()}..${to.toISOString()}`);
}

function assertWithin(moment, [from, to], [minMs, maxMs], what) {
  assertBetween(moment, new Date(from.getTime() + minMs), new Date(to.getTime() + maxMs), what);
}

describe('OUTBOX_QUEUE and the migrations', { skip: testDb.skip }, () => {
  test('each queue names its table, the index of its ready rows on status and next_attempt_at, the unique index of its dedup key and the columns it writes', async () => {
    const { tables } = await testDb.run(() => readStructure(testDb.name));

    Object.values(OUTBOX_QUEUE).forEach((queue) => {
      const { indexes, columns } = tables[queue.table];

      assert.equal(indexes[queue.readyIndex].columns, 'status, next_attempt_at', queue.table);
      assert.deepEqual(pick(indexes[queue.dedupIndex], ['columns', 'unique']), { columns: 'dedup_key', unique: 'YES' }, queue.table);
      assert.ok(Object.hasOwn(columns, queue.successAtColumn), queue.table);
      assert.equal(Object.hasOwn(columns, 'channel'), queue.hasChannel, queue.table);
      assert.equal(Object.hasOwn(columns, 'user_id'), queue.hasUser, queue.table);
    });
  });
});

describe('insertOutboxRow', { skip: testDb.skip }, () => {
  test('writes a pending row due since clockSkew ago by the clock of the database, with its payload as JSON and its dedup key, and gives its id', async () => {
    const dedupKey = `welcome:${uuidv7()}:email`;
    const atStart = await readDbNow();
    const [id] = await insertNotifications(1, { dedupKey });
    const atEnd = await readDbNow();
    const row = await readRow(NOTIFICATIONS, id);

    assert.deepEqual(pick(row, ['user_id', 'channel', 'type', 'payload', 'dedup_key', 'status', 'attempts', 'claim_token', 'sent_at', 'read_at', 'last_error']), {
      user_id: user.id,
      channel: CHANNEL,
      type: TYPE,
      payload: PAYLOAD,
      dedup_key: dedupKey,
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
      claim_token: null,
      sent_at: null,
      read_at: null,
      last_error: null,
    });
    assertWithin(row.next_attempt_at, [atStart, atEnd], [-SKEW_MS, -SKEW_MS], 'next_attempt_at');
  });

  test('writes the row as it ends with isDone, sent at the moment of the insert: no claim ever takes it', async () => {
    const atStart = await readDbNow();
    const [id] = await insertNotifications(1, { channel: OTHER_CHANNEL, isDone: true });
    const atEnd = await readDbNow();
    const row = await readRow(NOTIFICATIONS, id);

    assert.equal(row.status, OUTBOX_STATUS.SENT);
    assertBetween(row.sent_at, atStart, atEnd, 'sent_at');
    assert.deepEqual((await claim(5, { types: [TYPE], channels: [OTHER_CHANNEL] })).rows, []);
  });

  test('writes a task about no user, or about one, with no channel, and one with isDone as done', async () => {
    const [aboutNobody] = await insertTasks(1);
    const [aboutUser] = await insertTasks(1, { userId: user.id });
    const [done] = await insertTasks(1, { isDone: true });
    const rows = await readRows(TASKS, [aboutNobody, aboutUser, done]);

    assert.deepEqual(rows.map((row) => [row.user_id, row.status, row.done_at === null]), [
      [null, OUTBOX_STATUS.PENDING, true],
      [user.id, OUTBOX_STATUS.PENDING, true],
      [null, OUTBOX_STATUS.DONE, false],
    ]);
  });

  test('leaves no row behind when the transaction it was written in rolls back', async () => {
    const written = [];

    await assert.rejects(pool.run(() => withTransaction(async () => {
      written.push(await insertOutboxRow(NOTIFICATIONS, toRow()));

      throw new Error('the event fails');
    })), /the event fails/);

    assert.equal(written.length, 1);
    assert.equal(await readRow(NOTIFICATIONS, written[0]), undefined);
  });

  test('gives null and writes no second row for a dedup key that has one, in a transaction after it and in the same one', async () => {
    const dedupKey = `welcome:${uuidv7()}:email`;
    const [first] = await insertNotifications(1, { dedupKey });
    const again = await pool.run(() => withTransaction(() => insertOutboxRow(NOTIFICATIONS, toRow({ dedupKey }))));
    const sameTransaction = await pool.run(() => withTransaction(async () => {
      const otherKey = `${dedupKey}:other`;

      return [await insertOutboxRow(NOTIFICATIONS, toRow({ dedupKey: otherKey })), await insertOutboxRow(NOTIFICATIONS, toRow({ dedupKey: otherKey }))];
    }));
    const [{ total }] = await testDb.readRows('SELECT COUNT(*) AS total FROM notifications WHERE dedup_key LIKE :pattern', { pattern: `${dedupKey}%` });

    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.equal(again, null);
    assert.match(sameTransaction[0], /^[0-9a-f-]{36}$/);
    assert.equal(sameTransaction[1], null);
    assert.equal(total, 2);
  });

  const RACES = [
    ['gets null once the first commits', true],
    ['writes a row of its own once the first rolls back', false],
  ];

  RACES.forEach(([ending, isCommitted]) => {
    test(`of two transactions that write one dedup key at once, the second waits for the first and ${ending}`, { timeout: HANG_TIMEOUT_MS }, async (t) => {
      const dedupKey = `race:${uuidv7()}`;
      const other = testDb.open({}, t);
      const inserted = Promise.withResolvers();
      const decided = Promise.withResolvers();
      const first = pool.run(() => withTransaction(async () => {
        inserted.resolve(await insertOutboxRow(NOTIFICATIONS, toRow({ dedupKey })));
        await decided.promise;

        if (!isCommitted) {
          throw new Error('the first rolls back');
        }
      }));
      const firstId = await Promise.race([inserted.promise, first]);
      const second = other.run(() => withTransaction(() => insertOutboxRow(NOTIFICATIONS, toRow({ dedupKey }))));

      await waitForBlockedSessions(testDb, 'INSERT INTO notifications', 1);
      decided.resolve();

      const [firstResult, secondResult] = await Promise.allSettled([first, second]);
      const rows = await testDb.readRows('SELECT id FROM notifications WHERE dedup_key = :dedupKey', { dedupKey });

      assert.equal(firstResult.status, isCommitted ? 'fulfilled' : 'rejected');
      assert.equal(secondResult.status, 'fulfilled');
      assert.deepEqual(rows.map((row) => row.id), [isCommitted ? firstId : secondResult.value]);
      assert.equal(secondResult.value === null, isCommitted);
    });
  });

  test('fails on a user that is not there: a broken foreign key is not taken for a duplicate', async () => {
    const error = await rejectionOf(pool.run(() => withTransaction(() => insertOutboxRow(NOTIFICATIONS, toRow({ userId: uuidv7(), dedupKey: `orphan:${uuidv7()}` })))));

    assert.equal(findDbError(error)?.code, 'ER_NO_REFERENCED_ROW_2');
  });
});

describe('claimRows', { skip: testDb.skip }, () => {
  test('takes the due rows oldest first up to the limit, counts an attempt, leases them by the clock of the database, and gives them in camelCase with the token of the claim', async () => {
    const ids = await insertNotifications(4);

    await staggerDue(NOTIFICATIONS, ids);

    const atStart = await readDbNow();
    const { token, rows } = await claim(2);
    const atEnd = await readDbNow();
    const left = await readRows(NOTIFICATIONS, ids.slice(2));

    assert.deepEqual(rows.map((row) => row.id), ids.slice(0, 2));
    rows.forEach((row) => {
      assert.deepEqual(pick(row, ['userId', 'channel', 'type', 'payload', 'status', 'attempts', 'claimToken']), {
        userId: user.id,
        channel: CHANNEL,
        type: TYPE,
        payload: PAYLOAD,
        status: OUTBOX_STATUS.PROCESSING,
        attempts: 1,
        claimToken: token,
      });
      assertWithin(row.nextAttemptAt, [atStart, atEnd], [LEASE_MS, LEASE_MS], 'the end of the lease');
    });
    assert.deepEqual(left.map((row) => [row.status, row.attempts, row.claim_token]), [[OUTBOX_STATUS.PENDING, 0, null], [OUTBOX_STATUS.PENDING, 0, null]]);
  });

  test('leaves a row that is not due yet, one of a type or a channel it was not given, and one another claim holds', async () => {
    const [due, later, otherType, otherChannel, held] = (await Promise.all([
      insertNotifications(1),
      insertNotifications(1),
      insertNotifications(1, { type: OTHER_TYPE }),
      insertNotifications(1, { channel: OTHER_CHANNEL }),
      insertNotifications(1),
    ])).flat();

    await setColumns(NOTIFICATIONS, [later], { attempts: 1 });
    await testDb.readRows('UPDATE notifications SET next_attempt_at = CURRENT_TIMESTAMP(3) + INTERVAL 1 HOUR WHERE id = :id', { id: later });
    await setColumns(NOTIFICATIONS, [held], { status: OUTBOX_STATUS.PROCESSING, claim_token: uuidv7() });

    const { rows } = await claim(10);
    const others = await readRows(NOTIFICATIONS, [later, otherType, otherChannel]);

    assert.deepEqual(rows.map((row) => row.id), [due]);
    assert.deepEqual(others.map((row) => row.status), [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PENDING]);
    assert.equal((await readRow(NOTIFICATIONS, held)).attempts, 0);
  });

  test('takes a row written, and one given back, while the clock of the database read up to clockSkew ahead of the clock of the claim', async () => {
    const ids = await insertNotifications(2);
    const { token, rows: [first] } = await claim(1);

    await pool.run(() => releaseRows(NOTIFICATIONS, { ids: [first.id], token }));
    await stepClockBack(NOTIFICATIONS, ids);

    const { rows } = await claim(2);

    assert.deepEqual(rows.map((row) => row.id).toSorted(), ids.toSorted());
  });

  test('reads the index of the ready rows in its own order, for both queues: no sort of its own, which would lock every ready row', async (t) => {
    const sink = createLogSink();
    const logged = testDb.open({ worker: WORKER, logger: { level: 'debug', stream: sink.stream } }, t);

    await insertNotifications(3);
    await insertTasks(3);
    await logged.run(async () => {
      await claimRows(NOTIFICATIONS, { filter: FILTER, limit: 2 });
      await claimRows(TASKS, { filter: TASK_FILTER, limit: 2 });
      await recoverRows(NOTIFICATIONS, { filter: FILTER, limit: 2 });
      await findStuckRow(TASKS);
    });

    const reads = findLogLines(sink, QUERY_VALUES_MESSAGE).map((line) => line.sql).filter((sql) => sql.includes('FORCE INDEX (idx_'));
    const plans = await Promise.all(reads.map((sql) => testDb.readRows(`EXPLAIN ${sql}`)));

    assert.equal(reads.length, 5);
    plans.forEach(([plan], index) => {
      assert.match(plan.key, /^idx_(notifications|tasks)_ready$/, reads[index]);
      assert.doesNotMatch(plan.Extra, /filesort/, reads[index]);
    });
  });

  test('locks only the rows it returns: a claim beside it skips them, takes the rest, and the two share no row', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const ids = await insertNotifications(6);
    const keeper = await testDb.openKeeper(t);
    const other = testDb.open({ worker: WORKER }, t);
    const claimed = Promise.withResolvers();
    const finished = Promise.withResolvers();

    await staggerDue(NOTIFICATIONS, ids);

    const holding = pool.run(() => withTransaction(async () => {
      claimed.resolve(await claimRows(NOTIFICATIONS, { filter: FILTER, limit: 2 }));
      await finished.promise;
    }, { isolation: ISOLATION_LEVEL.READ_COMMITTED }));
    const first = await Promise.race([claimed.promise, holding]);
    const [free] = await keeper.query('SELECT id FROM notifications WHERE id IN (?) FOR UPDATE SKIP LOCKED', [ids]);
    const second = await claim(10, FILTER, other);

    finished.resolve();
    await holding;

    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(first.rows.map((row) => row.id), ids.slice(0, 2));
    assert.deepEqual(free.map((row) => row.id).toSorted(), ids.slice(2).toSorted());
    assert.deepEqual(second.rows.map((row) => row.id), ids.slice(2));
    assert.deepEqual(rows.map((row) => [row.claim_token, row.attempts]), ids.map((id, index) => [index < 2 ? first.token : second.token, 1]));
  });

  test('of three workers that claim at once until nothing is left, each due row goes to one of them, once', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const ids = await insertNotifications(STRESS_ROWS);
    const workers = Array.from({ length: STRESS_WORKERS }, () => testDb.open({ worker: WORKER }, t));

    async function claimUntilEmpty(target, taken = []) {
      const { rows } = await claim(STRESS_LIMIT, FILTER, target);

      return rows.length
        ? claimUntilEmpty(target, [...taken, ...rows.map((row) => row.id)])
        : taken;
    }

    const taken = (await Promise.all(workers.map((worker) => claimUntilEmpty(worker)))).flat();
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.equal(taken.length, STRESS_ROWS);
    assert.deepEqual(taken.toSorted(), ids.toSorted());
    rows.forEach((row) => assert.deepEqual([row.status, row.attempts], [OUTBOX_STATUS.PROCESSING, 1]));
  });
});

describe('completeRow, retryRow and releaseRows', { skip: testDb.skip }, () => {
  test('completeRow ends a row of its claim as sent: the payload loses its secret, the moment is written, the claim and the error are cleared', async () => {
    await insertNotifications(1);

    const { rows: [row] } = await claim(1);
    const atStart = await readDbNow();
    const isHeld = await pool.run(() => completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.SENT }));
    const atEnd = await readDbNow();
    const stored = await readRow(NOTIFICATIONS, row.id);

    assert.equal(isHeld, true);
    assert.deepEqual(pick(stored, ['status', 'payload', 'claim_token', 'last_error', 'attempts']), {
      status: OUTBOX_STATUS.SENT,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
      last_error: null,
      attempts: 1,
    });
    assertBetween(stored.sent_at, atStart, atEnd, 'sent_at');
    assertBetween(stored.next_attempt_at, atStart, atEnd, 'next_attempt_at');
  });

  test('completeRow cancels or fails a row with its reason, erases the secret as well and writes no moment of success', async () => {
    await insertNotifications(2);
    await insertTasks(1, { payload: { secret: 'x', pictureUrl: 'https://example.com/a.png' } });

    const { rows: [cancelled, failed] } = await claim(2);
    const { rows: [task] } = await pool.run(() => claimRows(TASKS, { filter: TASK_FILTER, limit: 1 }));

    await pool.run(() => Promise.all([
      completeRow(NOTIFICATIONS, cancelled, { status: OUTBOX_STATUS.CANCELLED, error: 'user-gone' }),
      completeRow(NOTIFICATIONS, failed, { status: OUTBOX_STATUS.FAILED, error: new Error('connect ECONNREFUSED 127.0.0.1:25') }),
      completeRow(TASKS, task, { status: OUTBOX_STATUS.DONE }),
    ]));

    const rows = await readRows(NOTIFICATIONS, [cancelled.id, failed.id]);
    const storedTask = await readRow(TASKS, task.id);

    assert.deepEqual(rows.map((row) => [row.status, row.last_error, row.sent_at, row.payload, row.claim_token]), [
      [OUTBOX_STATUS.CANCELLED, 'user-gone', null, PUBLIC_PAYLOAD, null],
      [OUTBOX_STATUS.FAILED, 'Error::connect ECONNREFUSED 127.0.0.1:25', null, PUBLIC_PAYLOAD, null],
    ]);
    assert.deepEqual([storedTask.status, storedTask.payload, storedTask.done_at instanceof Date], [OUTBOX_STATUS.DONE, { pictureUrl: 'https://example.com/a.png' }, true]);
  });

  test('completeRow and retryRow write nothing over a claim that was lost: false, one warning each with the ids only, and the row as its new holder left it', async (t) => {
    const sink = createLogSink();
    const logged = testDb.open({ worker: WORKER, logger: { level: 'warn', stream: sink.stream } }, t);

    await insertNotifications(1);

    const { rows: [row] } = await claim(1);
    const holder = uuidv7();

    await setColumns(NOTIFICATIONS, [row.id], { claim_token: holder });

    const results = await logged.run(() => Promise.all([
      completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.SENT }),
      retryRow(NOTIFICATIONS, row, { error: 'temporary', delayMs: 1000 }),
    ]));
    const stored = await readRow(NOTIFICATIONS, row.id);
    const warnings = findLogLines(sink, CLAIM_LOST_MESSAGE);

    assert.deepEqual(results, [false, false]);
    assert.deepEqual([stored.status, stored.claim_token, stored.payload, stored.last_error], [OUTBOX_STATUS.PROCESSING, holder, PAYLOAD, null]);
    assert.deepEqual(warnings.map((line) => line.outbox), [{ table: 'notifications', id: row.id }, { table: 'notifications', id: row.id }]);
  });

  test('completeRow gives false for a row that has ended already, and writes nothing', async () => {
    await insertNotifications(1);

    const { rows: [row] } = await claim(1);

    await pool.run(() => completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.CANCELLED, error: 'first' }));

    assert.equal(await pool.run(() => completeRow(NOTIFICATIONS, row, { status: OUTBOX_STATUS.SENT })), false);
    assert.deepEqual(pick(await readRow(NOTIFICATIONS, row.id), ['status', 'last_error', 'sent_at']), { status: OUTBOX_STATUS.CANCELLED, last_error: 'first', sent_at: null });
  });

  test('retryRow puts the row back for after the delay by the clock of the database, keeps its secret, and writes its error short and masked', async () => {
    await insertNotifications(1);

    const { rows: [row] } = await claim(1);
    const error = new Error(`Duplicate entry 'ada@example.com' for key 'uq_users_email' from https://upstream.test/send?token=s3cr3t ${'x'.repeat(600)}`);
    const atStart = await readDbNow();
    const isHeld = await pool.run(() => retryRow(NOTIFICATIONS, row, { error, delayMs: FIRST_STEP_MS }));
    const atEnd = await readDbNow();
    const stored = await readRow(NOTIFICATIONS, row.id);

    assert.equal(isHeld, true);
    assert.deepEqual(pick(stored, ['status', 'claim_token', 'attempts', 'payload', 'sent_at']), {
      status: OUTBOX_STATUS.PENDING,
      claim_token: null,
      attempts: 1,
      payload: PAYLOAD,
      sent_at: null,
    });
    assertWithin(stored.next_attempt_at, [atStart, atEnd], [FIRST_STEP_MS, FIRST_STEP_MS], 'next_attempt_at');
    assert.ok(stored.last_error.length <= 500, `${stored.last_error.length} characters`);
    assert.ok(stored.last_error.startsWith("Error::Duplicate entry '***' for key 'uq_users_email' from https://upstream.test/send x"), stored.last_error);
    assert.doesNotMatch(stored.last_error, /ada@example\.com|s3cr3t/);
  });

  test('releaseRows gives back the untried rows of a claim, due since clockSkew ago, with the attempt the claim counted taken back; another token releases nothing', async () => {
    const ids = await insertNotifications(3);

    await staggerDue(NOTIFICATIONS, ids);

    const { token } = await claim(3);
    const atStart = await readDbNow();
    const released = await pool.run(() => releaseRows(NOTIFICATIONS, { ids: ids.slice(1), token }));
    const atEnd = await readDbNow();
    const strangers = await pool.run(() => releaseRows(NOTIFICATIONS, { ids, token: uuidv7() }));
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual([released, strangers], [2, 0]);
    assert.deepEqual(rows.map((row) => [row.status, row.attempts, row.claim_token]), [
      [OUTBOX_STATUS.PROCESSING, 1, token],
      [OUTBOX_STATUS.PENDING, 0, null],
      [OUTBOX_STATUS.PENDING, 0, null],
    ]);
    rows.slice(1).forEach((row) => assertWithin(row.next_attempt_at, [atStart, atEnd], [-SKEW_MS, -SKEW_MS], 'next_attempt_at'));
  });
});

describe('recoverRows', { skip: testDb.skip }, () => {
  test('takes back the rows whose lease has ended: one at maxAttempts fails with its secret erased and an alert, the other goes back with the backoff of its attempts', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const alerting = openAlerting(t, receiver);
    const ids = await insertNotifications(3);

    await staggerDue(NOTIFICATIONS, ids);

    const { token } = await claim(3);
    const [exhausted, expired] = ids;

    await setColumns(NOTIFICATIONS, [exhausted], { attempts: WORKER.maxAttempts });
    await dateDue(NOTIFICATIONS, [exhausted, expired], [ENDED_SECONDS, ENDED_SECONDS]);

    const atStart = await readDbNow();
    const count = await alerting.run(() => recoverRows(NOTIFICATIONS, { filter: FILTER, limit: 10 }));
    const atEnd = await readDbNow();
    const [failedRow, pendingRow, leasedRow] = await readRows(NOTIFICATIONS, ids);
    const [message] = receiver.requests.map((request) => request.body);

    assert.equal(count, 2);
    assert.deepEqual(pick(failedRow, ['status', 'claim_token', 'payload', 'last_error', 'attempts']), {
      status: OUTBOX_STATUS.FAILED,
      claim_token: null,
      payload: PUBLIC_PAYLOAD,
      last_error: 'lease expired',
      attempts: WORKER.maxAttempts,
    });
    assert.deepEqual(pick(pendingRow, ['status', 'claim_token', 'payload', 'last_error', 'attempts']), {
      status: OUTBOX_STATUS.PENDING,
      claim_token: null,
      payload: PAYLOAD,
      last_error: 'lease expired',
      attempts: 1,
    });
    assertWithin(pendingRow.next_attempt_at, [atStart, atEnd], [FIRST_STEP_MS * 0.8 - 1, FIRST_STEP_MS * 1.2 + 1], 'the backoff');
    assert.deepEqual([leasedRow.status, leasedRow.claim_token], [OUTBOX_STATUS.PROCESSING, token]);
    assert.deepEqual(readTitles(receiver), ['Notification failed']);
    assert.deepEqual(pick(readBlock(message, 'Error'), ['message', 'table', 'id', 'type', 'channel', 'attempts']), {
      message: 'An outbox row failed its last attempt',
      table: 'notifications',
      id: exhausted,
      type: TYPE,
      channel: CHANNEL,
      attempts: WORKER.maxAttempts,
    });
    assert.equal(readBlock(message, 'Error').cause.message, 'lease expired');
  });

  test('takes back no row of a type or a channel it was not given', async () => {
    const ids = await insertNotifications(1, { type: OTHER_TYPE });
    const tasks = await insertTasks(1);

    await claim(1, { types: [OTHER_TYPE], channels: [CHANNEL] });
    await pool.run(() => claimRows(TASKS, { filter: TASK_FILTER, limit: 1 }));
    await dateDue(NOTIFICATIONS, ids, [ENDED_SECONDS]);
    await dateDue(TASKS, tasks, [ENDED_SECONDS]);

    // One after another: a recovery skips a row another one is reading past at that moment, whatever their filters.
    const counts = await pool.run(() => mapSeries([
      [NOTIFICATIONS, FILTER],
      [NOTIFICATIONS, { types: [OTHER_TYPE], channels: [OTHER_CHANNEL] }],
      [TASKS, { types: [OTHER_TYPE] }],
      [TASKS, TASK_FILTER],
    ], ([queue, filter]) => recoverRows(queue, { filter, limit: 10 })));

    assert.deepEqual(counts, [0, 0, 0, 1]);
    assert.equal((await readRow(NOTIFICATIONS, ids[0])).status, OUTBOX_STATUS.PROCESSING);
  });
});

describe('findStuckRow and checkStuckOutbox', { skip: testDb.skip }, () => {
  test('find nothing while every due row is younger than stuckAfter, and a row in its backoff is not due at all', async () => {
    const [young, waiting] = await insertNotifications(2);

    await dateDue(NOTIFICATIONS, [young, waiting], [10 * MINUTE_SECONDS, -60 * MINUTE_SECONDS]);
    await setColumns(NOTIFICATIONS, [waiting], { created_at: new Date('2020-01-01T00:00:00.000Z') });

    assert.deepEqual(await pool.run(() => Promise.all([findStuckRow(NOTIFICATIONS), findStuckRow(TASKS), checkStuckOutbox(TASKS)])), [null, null, null]);
  });

  test('find the due row that has waited longest, of a type no worker may know, by the clock of the database', async () => {
    const [newer, older] = (await Promise.all([insertNotifications(1), insertNotifications(1, { type: LEGACY_TYPE })])).flat();

    await dateDue(NOTIFICATIONS, [newer, older], [20 * MINUTE_SECONDS, 30 * MINUTE_SECONDS]);

    const finding = await pool.run(() => findStuckRow(NOTIFICATIONS));

    assert.deepEqual(pick(finding, ['status', 'type', 'channel']), { status: OUTBOX_STATUS.PENDING, type: LEGACY_TYPE, channel: CHANNEL });
    assert.ok(finding.waitedMs >= 30 * MINUTE_SECONDS * 1000 && finding.waitedMs < 30 * MINUTE_SECONDS * 1000 + AGE_SLACK_MS, `${finding.waitedMs} ms`);
  });

  test('find a claimed row whose lease ended longer ago than the oldest due row waited, and a task without a channel', async () => {
    const [due, claimed] = await insertNotifications(2);
    const [task] = await insertTasks(1);

    await staggerDue(NOTIFICATIONS, [claimed, due]);
    await claim(1);
    await dateDue(NOTIFICATIONS, [due, claimed], [20 * MINUTE_SECONDS, 40 * MINUTE_SECONDS]);
    await dateDue(TASKS, [task], [16 * MINUTE_SECONDS]);

    const [finding, taskFinding] = await pool.run(() => Promise.all([findStuckRow(NOTIFICATIONS), findStuckRow(TASKS)]));

    assert.deepEqual(pick(finding, ['status', 'type', 'channel']), { status: OUTBOX_STATUS.PROCESSING, type: TYPE, channel: CHANNEL });
    assert.ok(finding.waitedMs >= 40 * MINUTE_SECONDS * 1000, `${finding.waitedMs} ms`);
    assert.deepEqual(Object.keys(taskFinding), ['status', 'type', 'waitedMs']);
    assert.deepEqual(pick(taskFinding, ['status', 'type']), { status: OUTBOX_STATUS.PENDING, type: TASK_TYPE });
  });

  test('checkStuckOutbox alerts what it finds as a failure of the outbox, and gives the finding', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const alerting = openAlerting(t, receiver);
    const [id] = await insertNotifications(1);

    await dateDue(NOTIFICATIONS, [id], [20 * MINUTE_SECONDS]);

    const finding = await alerting.run(() => checkStuckOutbox(NOTIFICATIONS));
    const [message] = receiver.requests.map((request) => request.body);

    assert.equal(finding.status, OUTBOX_STATUS.PENDING);
    assert.deepEqual(readTitles(receiver), ['Notification outbox is stuck']);
    assert.equal(message.throttleClass, 'failure');
    assert.deepEqual(readBlock(message, 'Error'), {
      message: 'The oldest due row has waited longer than config.worker.stuckAfter: no worker takes it',
      table: 'notifications',
      ...finding,
    });
  });
});

describe('wakeWorkers', { skip: testRedis.skip }, () => {
  test('publishes the table of the queue on the wake channel of the outbox, under the prefix of the app', async () => {
    const { redis, run } = testRedis;
    const messages = [];
    const unsubscribe = redis.subscribe(WAKE_CHANNEL, (message) => messages.push(message));

    try {
      await waitFor(async () => (await testRedis.admin.pubsub('NUMSUB', redis.toChannel(WAKE_CHANNEL)))[1] === 1, 'the subscription');

      assert.deepEqual(await run(() => Promise.all([wakeWorkers(NOTIFICATIONS), wakeWorkers(TASKS)])), [true, true]);
      await waitFor(() => messages.length === 2, 'the wakes');
      assert.deepEqual(messages.toSorted(), ['notifications', 'tasks']);
    } finally {
      unsubscribe();
    }
  });
});
