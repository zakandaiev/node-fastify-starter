import { createContext, runInContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { claimRows, insertOutboxRow, WAKE_CHANNEL } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { publish } from '#core/redis/index.js';
import { createTaskDrain } from '#core/task/drain.js';
import { cancelUserTasks, enqueueTask, isTaskClaimed } from '#core/task/index.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import { mapSeries } from '#utils/async.js';
import { isUuid, uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import {
  after,
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const testRedis = await createTestRedis();
const { up } = bindMigrator(testDb);

const TYPE = TASK_TYPE.USER_PROVIDER_PICTURE;
const UNKNOWN_TYPE = 'user.unknown';

// The provider of the config of the tests is off: it has no credentials.
const PAYLOAD = Object.freeze({ providerId: 'google', pictureUrl: 'https://lh3.googleusercontent.com/a/photo.png' });
const OTHER_PAYLOAD = Object.freeze({ providerId: 'telegram', pictureUrl: 'https://t.me/i/userpic/320/photo.jpg' });

// Published after the calls a test watches: Redis hands over the messages of one client in the order it took them, so a
// wake that has not come before it was never published.
const SENTINEL = 'sentinel';

const NOTHING_DRAINED = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});

const TASK_SQL = `
  SELECT id, type, user_id, payload, dedup_key, status, attempts, claim_token, last_error, done_at,
    next_attempt_at <= CURRENT_TIMESTAMP(3) AS is_due
  FROM tasks
  WHERE id = :id
`;
const KEYED_SQL = 'SELECT id, payload FROM tasks WHERE dedup_key IN (:keys)';
const COUNT_SQL = 'SELECT COUNT(*) AS total FROM tasks';
const INSERT_USER_SQL = 'INSERT INTO users (id) VALUES (:id)';

// "is_now" within a minute either way: the clock of the database steps back now and then.
const STATE_SQL = `
  SELECT status, claim_token, last_error, payload,
    next_attempt_at BETWEEN CURRENT_TIMESTAMP(3) - INTERVAL 1 MINUTE AND CURRENT_TIMESTAMP(3) + INTERVAL 1 MINUTE AS is_now
  FROM tasks
  WHERE id = :id
`;
const END_SQL = `
  UPDATE tasks
  SET status = :status, claim_token = :claimToken, last_error = :lastError,
    next_attempt_at = CURRENT_TIMESTAMP(3) + INTERVAL 10 MINUTE
  WHERE id = :id
`;
// What a claim beside an open transaction takes of the row: nothing while the transaction holds it.
const SKIP_LOCKED_SQL = 'SELECT id FROM tasks WHERE id = ? FOR UPDATE SKIP LOCKED';

const REASON = 'avatar-changed';
const SECRET = 'a one-time secret';

const user = { id: null };

if (!testDb.skip) {
  before(async () => {
    await up();
    user.id = uuidv7();
    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: user.id });
  });

  beforeEach(() => testDb.readRows(`DELETE FROM ${TABLE.TASKS}`));
}

function toDedupKey() {
  return `picture:${uuidv7()}`;
}

function runInTransaction(fn) {
  return testDb.run(() => withTransaction(fn));
}

async function readTask(id) {
  const [row = null] = await testDb.readRows(TASK_SQL, { id });

  return row;
}

function readKeyed(keys) {
  return testDb.readRows(KEYED_SQL, { keys });
}

async function countTasks() {
  const [{ total }] = await testDb.readRows(COUNT_SQL);

  return total;
}

async function readState(id) {
  const [row] = await testDb.readRows(STATE_SQL, { id });

  return row;
}

function readStates(ids) {
  return mapSeries(ids, (id) => readState(id));
}

async function insertPlainUser() {
  const id = uuidv7();

  await testDb.readRows(INSERT_USER_SQL, { id });

  return id;
}

function claimTask() {
  return testDb.run(() => claimRows(OUTBOX_QUEUE.TASKS, { filter: { types: [TYPE] }, limit: 1 }));
}

function pendingTaskOf(id, fields) {
  return {
    id,
    type: TYPE,
    user_id: null,
    payload: {},
    dedup_key: null,
    status: OUTBOX_STATUS.PENDING,
    attempts: 0,
    claim_token: null,
    last_error: null,
    done_at: null,
    is_due: 1,
    ...fields,
  };
}

describe('enqueueTask', { skip: testDb.skip }, () => {
  test('writes a pending task of its type, its user, its payload and its dedupKey, due at once, and gives its id; a task may be about no user and have no key', async () => {
    const dedupKey = toDedupKey();
    const ids = await runInTransaction(async () => [
      await enqueueTask({
        type: TYPE,
        userId: user.id,
        payload: PAYLOAD,
        dedupKey,
      }),
      await enqueueTask({ type: TYPE }),
    ]);

    assert.deepEqual(await Promise.all(ids.map((id) => readTask(id))), [
      pendingTaskOf(ids[0], { user_id: user.id, payload: PAYLOAD, dedup_key: dedupKey }),
      pendingTaskOf(ids[1]),
    ]);
  });

  test('leaves nothing behind a transaction that rolls back, nor behind a savepoint that does inside one that commits', async () => {
    const failure = new Error('The event the task is for has failed');
    const keys = [toDedupKey(), toDedupKey()];

    await assert.rejects(runInTransaction(async () => {
      await enqueueTask({ type: TYPE, payload: PAYLOAD, dedupKey: keys[0] });

      throw failure;
    }), failure);
    await runInTransaction(() => assert.rejects(withTransaction(async () => {
      await enqueueTask({ type: TYPE, payload: PAYLOAD, dedupKey: keys[1] });

      throw failure;
    }), failure));

    assert.deepEqual(await readKeyed(keys), []);
    assert.equal(await countTasks(), 0);
  });

  test('gives null for a dedupKey that has a task already, in a later transaction or in the same one, and leaves that task as it was', async () => {
    const keys = [toDedupKey(), toDedupKey()];
    const first = await runInTransaction(() => enqueueTask({ type: TYPE, payload: PAYLOAD, dedupKey: keys[0] }));
    const again = await runInTransaction(() => enqueueTask({ type: TYPE, payload: OTHER_PAYLOAD, dedupKey: keys[0] }));
    const inOne = await runInTransaction(async () => [
      await enqueueTask({ type: TYPE, payload: PAYLOAD, dedupKey: keys[1] }),
      await enqueueTask({ type: TYPE, payload: OTHER_PAYLOAD, dedupKey: keys[1] }),
    ]);

    assert.deepEqual([again, inOne[1]], [null, null]);
    assert.deepEqual(await Promise.all(keys.map((key) => readKeyed([key]))), [[{ id: first, payload: PAYLOAD }], [{ id: inOne[0], payload: PAYLOAD }]]);
    assert.equal(await countTasks(), 2);
  });
});

describe('enqueueTask: the wake of the workers', { skip: testDb.skip || testRedis.skip }, () => {
  const wakes = { messages: [], unsubscribe: null };

  // The context of the test database with the Redis of the tests in it: the wake goes out on its channel.
  function runWithRedis(fn) {
    return runInContext(createContext({ ...testDb.context, redis: testRedis.redis, cacheRedis: testRedis.redis }), fn);
  }

  // The wakes published since the last read.
  async function readWakes() {
    await testRedis.run(() => publish(WAKE_CHANNEL, SENTINEL));
    await waitFor(() => wakes.messages.includes(SENTINEL), 'the sentinel');

    return wakes.messages.splice(0, wakes.messages.indexOf(SENTINEL) + 1).slice(0, -1);
  }

  before(async () => {
    wakes.unsubscribe = testRedis.redis.subscribe(WAKE_CHANNEL, (message) => wakes.messages.push(message));
    await waitFor(async () => (await testRedis.admin.pubsub('NUMSUB', testRedis.redis.toChannel(WAKE_CHANNEL)))[1] === 1, 'the subscription');
  });

  after(() => wakes.unsubscribe?.());

  test('wakes the workers on the channel of the outbox once the transaction that writes a task commits, not before it, once for each task', async () => {
    const inside = await runWithRedis(() => withTransaction(async () => {
      await enqueueTask({ type: TYPE, userId: user.id, payload: PAYLOAD });
      await enqueueTask({ type: TYPE, userId: user.id, payload: OTHER_PAYLOAD });

      return readWakes();
    }));

    assert.deepEqual([inside, await readWakes()], [[], [TABLE.TASKS, TABLE.TASKS]]);
  });

  test('wakes nobody for a task its transaction or its savepoint has rolled back, nor for a dedupKey that has a task', async () => {
    const failure = new Error('The event the task is for has failed');
    const dedupKey = toDedupKey();

    await runWithRedis(() => withTransaction(() => enqueueTask({ type: TYPE, payload: PAYLOAD, dedupKey })));

    const written = await readWakes();

    await assert.rejects(runWithRedis(() => withTransaction(async () => {
      await enqueueTask({ type: TYPE, payload: PAYLOAD });

      throw failure;
    })), failure);
    await runWithRedis(() => withTransaction(() => assert.rejects(withTransaction(async () => {
      await enqueueTask({ type: TYPE, payload: PAYLOAD });

      throw failure;
    }), failure)));
    await runWithRedis(() => withTransaction(() => enqueueTask({ type: TYPE, payload: OTHER_PAYLOAD, dedupKey })));

    assert.deepEqual([written, await readWakes()], [[TABLE.TASKS], []]);
    assert.equal(await countTasks(), 1);
  });
});

describe('cancelUserTasks', { skip: testDb.skip }, () => {
  test('cancels the pending and the processing tasks of its type for the user, with the reason as their last error, their claim and their secret gone and due now, and gives their number; the ended tasks of the user, the tasks of another type, of another user and of no user stay as they were, and so does every task behind a rollback', async () => {
    const otherId = await insertPlainUser();
    const ids = await runInTransaction(() => mapSeries([
      { userId: user.id, type: TYPE, payload: { ...PAYLOAD, secret: SECRET } },
      { userId: user.id, type: TYPE, payload: { ...PAYLOAD, secret: SECRET } },
      { userId: user.id, type: TYPE, payload: PAYLOAD },
      { userId: user.id, type: TYPE, payload: PAYLOAD },
      { userId: user.id, type: TYPE, payload: PAYLOAD },
      { userId: user.id, type: UNKNOWN_TYPE, payload: PAYLOAD },
      { userId: otherId, type: TYPE, payload: PAYLOAD },
      { type: TYPE, payload: PAYLOAD },
    ], (row) => insertOutboxRow(OUTBOX_QUEUE.TASKS, row)));
    const failure = new Error('The change the tasks are cancelled for has failed');

    await mapSeries([
      [ids[1], OUTBOX_STATUS.PROCESSING, uuidv7(), null],
      [ids[2], OUTBOX_STATUS.DONE, null, null],
      [ids[3], OUTBOX_STATUS.FAILED, null, 'Error::down'],
      [ids[4], OUTBOX_STATUS.CANCELLED, null, 'provider-off'],
    ], ([id, status, claimToken, lastError]) => testDb.readRows(END_SQL, {
      id,
      status,
      claimToken,
      lastError,
    }));

    const initial = await readStates(ids);

    await assert.rejects(runInTransaction(async () => {
      await cancelUserTasks({ userId: user.id, type: TYPE, reason: REASON });

      throw failure;
    }), failure);

    const behindRollback = await readStates(ids);
    const count = await runInTransaction(() => cancelUserTasks({ userId: user.id, type: TYPE, reason: REASON }));
    const final = await readStates(ids);
    const cancelled = {
      status: OUTBOX_STATUS.CANCELLED,
      claim_token: null,
      last_error: REASON,
      payload: PAYLOAD,
      is_now: 1,
    };

    assert.deepEqual(initial.slice(0, 2).map((row) => [row.status, row.payload.secret, row.is_now]), [[OUTBOX_STATUS.PENDING, SECRET, 1], [OUTBOX_STATUS.PROCESSING, SECRET, 0]]);
    assert.deepEqual(behindRollback, initial);
    assert.equal(count, 2);
    assert.deepEqual(final.slice(0, 2), [cancelled, cancelled]);
    assert.deepEqual(final.slice(2), initial.slice(2));
  });
});

describe('isTaskClaimed', { skip: testDb.skip }, () => {
  test('is true for a task processing under the claim of the row alone: false under another claim, for a pending task, for a task that is gone and for one cancelled since its claim', async () => {
    const id = await runInTransaction(() => enqueueTask({ type: TYPE, userId: user.id, payload: PAYLOAD }));
    const { rows: [row] } = await claimTask();
    const pendingId = await runInTransaction(() => enqueueTask({ type: TYPE, payload: OTHER_PAYLOAD }));
    const answers = await runInTransaction(() => mapSeries([
      row,
      { ...row, claimToken: uuidv7() },
      { id: pendingId, claimToken: row.claimToken },
      { id: uuidv7(), claimToken: row.claimToken },
    ], (task) => isTaskClaimed(task)));

    await runInTransaction(() => cancelUserTasks({ userId: user.id, type: TYPE, reason: REASON }));

    assert.equal(row.id, id);
    assert.deepEqual(answers, [true, false, false, false]);
    assert.equal(await runInTransaction(() => isTaskClaimed(row)), false);
  });

  test('holds the row of the task until its transaction ends: a claim or a recovery beside it skips the row meanwhile', async (t) => {
    const keeper = await testDb.openKeeper(t);

    await runInTransaction(() => enqueueTask({ type: TYPE, userId: user.id, payload: PAYLOAD }));

    const { rows: [row] } = await claimTask();

    async function countTaken() {
      const [rows] = await keeper.query(SKIP_LOCKED_SQL, [row.id]);

      return rows.length;
    }

    const inside = await runInTransaction(async () => [await isTaskClaimed(row), await countTaken()]);

    assert.deepEqual(inside, [true, 0]);
    assert.equal(await countTaken(), 1);
  });
});

describe('createTaskDrain', { skip: testDb.skip }, () => {
  test('claims the tasks of the types of TASK_HANDLERS alone and gives each to its handler: a copy of a picture of a provider that is off ends cancelled, and a task of a type no handler knows is left as it was', async () => {
    const [known, unknown] = await runInTransaction(async () => [
      await enqueueTask({ type: TYPE, userId: user.id, payload: { ...PAYLOAD, userId: user.id } }),
      await insertOutboxRow(OUTBOX_QUEUE.TASKS, { userId: user.id, type: UNKNOWN_TYPE, payload: {} }),
    ]);
    const drained = await testDb.run(() => createTaskDrain().drain());
    const [knownTask, unknownTask] = await Promise.all([known, unknown].map((id) => readTask(id)));

    assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 1 });
    assert.deepEqual([knownTask.status, knownTask.attempts, knownTask.last_error, knownTask.claim_token], [OUTBOX_STATUS.CANCELLED, 1, 'provider-off', null]);
    assert.deepEqual(unknownTask, pendingTaskOf(unknown, { type: UNKNOWN_TYPE, user_id: user.id }));
  });

  test('runs the handlers of the map it is given, with the payload and the row of each task with its claim, and claims nothing for an empty map; a change of a map after its drain is made reaches neither the claim nor the handler', async () => {
    const id = await runInTransaction(() => enqueueTask({ type: TYPE, userId: user.id, payload: { ...PAYLOAD, userId: user.id } }));
    const calls = [];
    const empty = {};
    const handlers = {
      [TYPE]: async (payload, row) => {
        calls.push([payload, row.id, isUuid(row.claimToken)]);

        return { status: OUTBOX_OUTCOME.SUCCESS };
      },
    };
    const emptyDrain = createTaskDrain({ handlers: empty });
    const drain = createTaskDrain({ handlers });

    empty[TYPE] = handlers[TYPE];
    handlers[TYPE] = () => assert.fail('A handler set after its drain was made ran');

    assert.deepEqual(await testDb.run(() => emptyDrain.drain()), NOTHING_DRAINED);
    assert.equal((await readTask(id)).status, OUTBOX_STATUS.PENDING);

    const drained = await testDb.run(() => drain.drain());
    const task = await readTask(id);

    assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 1 });
    assert.deepEqual(calls, [[{ ...PAYLOAD, userId: user.id }, id, true]]);
    assert.deepEqual([task.status, task.attempts, task.claim_token], [OUTBOX_STATUS.DONE, 1, null]);
  });
});
