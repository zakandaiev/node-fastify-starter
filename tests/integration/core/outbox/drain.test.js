import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createOutboxDrain, OUTBOX_OUTCOME, readLastRowLeaseMs } from '#core/outbox/drain.js';
import { cancelOutboxRow, insertOutboxRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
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
import { setTimeout as sleep } from 'node:timers/promises';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;

const TYPE = 'user.welcome';
const UNKNOWN_TYPE = 'user.unknown';
const TASK_TYPE = 'user.provider_picture';
const CHANNEL = 'email';
const FILTER = Object.freeze({ types: [TYPE], channels: [CHANNEL] });
const TASK_FILTER = Object.freeze({ types: [TASK_TYPE] });
const PAYLOAD = Object.freeze({ secret: '493201', name: 'Ada' });
const PUBLIC_PAYLOAD = Object.freeze({ name: 'Ada' });
const TASK_PAYLOAD = Object.freeze({ secret: 'x', pictureUrl: 'https://example.com/a.png' });
const TASK_PUBLIC_PAYLOAD = Object.freeze({ pictureUrl: 'https://example.com/a.png' });

const CANCEL_REASON = 'replaced';
const RETRY_ERROR = '451 try again later';

// The provider that took a message and the id it gave it, as a success of the notifications carries them.
const DELIVERY = Object.freeze({ provider: 'twilio', providerMessageId: `SM${'0123456789abcdef'.repeat(2)}` });

const WORKER = Object.freeze({
  batchSize: 3,
  lease: '10m',
  backoff: ['1m', '5m'],
  backoffSpread: 0.2,
  maxAttempts: 3,
});
const FIRST_STEP_MS = convertStringToMs(WORKER.backoff[0]);

// One row in hand outlasts the part of the lease the drain takes rows up in, by more than a timer may be late.
const SHORT_LEASE = '1s';
const SHORT_LEASE_MS = convertStringToMs(SHORT_LEASE);
const TIMER_SLACK_MS = 100;
const PAST_TAKE_UP_MS = SHORT_LEASE_MS - readLastRowLeaseMs(SHORT_LEASE_MS) + TIMER_SLACK_MS;

// Past by more than a step back of the clock of the database can hide.
const SKEW_SECONDS = Math.ceil(convertStringToSeconds(createTestConfig().worker.clockSkew));

// The server counts the wait for a lock in whole seconds.
const LOCK_WAIT = Object.freeze({ lockWaitTimeout: '1s' });

const SHORT_DEDUPE = '0.001s';
const HANG_TIMEOUT_MS = 15000;

const NOTHING_DONE = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});

const UNRECORDED_MESSAGE = 'An outbox row was done and its outcome could not be recorded: the next drain records it';
const FLUSH_FAILED_MESSAGE = 'An outbox row that was done is still not recorded: the next drain tries again';
const RECORD_FAILED_MESSAGE = 'The outcome of an outbox row could not be recorded: the row goes back once its lease ends';
const CLAIM_LOST_MESSAGE = 'An outbox row was taken from its claim before its outcome was recorded: a later attempt took it or it was cancelled, and a later attempt may repeat its work';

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

function openWorker(t, {
  receiver,
  sink,
  worker = {},
  db = {},
} = {}) {
  return testDb.open({
    worker: { ...WORKER, ...worker },
    db,
    env: receiver?.env.webhook,
    alert: { ...receiver?.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    logger: sink
      ? { level: 'warn', stream: sink.stream }
      : {},
  }, t);
}

function insertNotifications(count, overrides = {}) {
  return testDb.run(() => withTransaction(() => Promise.all(Array.from({ length: count }, () => insertOutboxRow(NOTIFICATIONS, {
    userId: user.id,
    type: TYPE,
    channel: CHANNEL,
    payload: PAYLOAD,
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

// The oldest row first: due the more seconds ago the earlier it comes.
function staggerDue(queue, ids) {
  return Promise.all(ids.map((id, index) => testDb.readRows(
    `UPDATE ${queue.table} SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :seconds SECOND WHERE id = :id`,
    { id, seconds: SKEW_SECONDS + ids.length - index },
  )));
}

function createDrain(processRow, { queue = NOTIFICATIONS, filter = FILTER } = {}) {
  return createOutboxDrain(queue, { readFilter: () => filter, processRow });
}

// processRow by the row: the outcome of the function the id of the row maps to.
function byRow(outcomes) {
  return async (row) => outcomes.get(row.id)(row);
}

function succeed() {
  return { status: OUTBOX_OUTCOME.SUCCESS };
}

function deliver() {
  return { status: OUTBOX_OUTCOME.SUCCESS, delivery: DELIVERY };
}

describe('createOutboxDrain: the outcomes of processRow', { skip: testDb.skip }, () => {
  test('a success sends the row and erases its secret; processRow gets the row as claimed, in camelCase, with its payload', async (t) => {
    const worker = openWorker(t);
    const [id] = await insertNotifications(1);
    const seen = [];
    const drain = createDrain(async (row) => {
      seen.push(row);

      return succeed();
    });

    const result = await worker.run(() => drain.drain());
    const stored = await readRow(NOTIFICATIONS, id);

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 1 });
    assert.deepEqual(pick(seen[0], ['id', 'userId', 'type', 'channel', 'payload', 'status', 'attempts']), {
      id,
      userId: user.id,
      type: TYPE,
      channel: CHANNEL,
      payload: PAYLOAD,
      status: OUTBOX_STATUS.PROCESSING,
      attempts: 1,
    });
    assert.match(seen[0].claimToken, /^[0-9a-f-]{36}$/);
    assert.deepEqual(pick(stored, ['status', 'payload', 'claim_token', 'last_error']), {
      status: OUTBOX_STATUS.SENT,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
      last_error: null,
    });
    assert.ok(stored.sent_at instanceof Date);
  });

  test('a success with its delivery writes the provider that took the row and the id it gave it with the row sent; a success without one writes neither', async (t) => {
    const worker = openWorker(t);
    const ids = await insertNotifications(2);
    const drain = createDrain(byRow(new Map([[ids[0], deliver], [ids[1], succeed]])));

    await worker.run(() => drain.drain());

    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(rows.map((row) => [row.status, row.provider, row.provider_message_id, row.payload]), [
      [OUTBOX_STATUS.SENT, DELIVERY.provider, DELIVERY.providerMessageId, PUBLIC_PAYLOAD],
      [OUTBOX_STATUS.SENT, null, null, PUBLIC_PAYLOAD],
    ]);
  });

  test('a cancel ends the row with the reason processRow gives, and erases its secret', async (t) => {
    const worker = openWorker(t);
    const [id] = await insertNotifications(1);
    const drain = createDrain(async () => ({ status: OUTBOX_OUTCOME.CANCELLED, reason: 'user-gone' }));

    await worker.run(() => drain.drain());

    assert.deepEqual(pick(await readRow(NOTIFICATIONS, id), ['status', 'last_error', 'payload', 'sent_at', 'attempts']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: 'user-gone',
      payload: PUBLIC_PAYLOAD,
      sent_at: null,
      attempts: 1,
    });
  });

  test('a cancel without a reason ends the row with no error', async (t) => {
    const worker = openWorker(t);
    const [id] = await insertNotifications(1);
    const drain = createDrain(async () => ({ status: OUTBOX_OUTCOME.CANCELLED }));

    await worker.run(() => drain.drain());

    assert.deepEqual(pick(await readRow(NOTIFICATIONS, id), ['status', 'last_error', 'payload']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: null,
      payload: PUBLIC_PAYLOAD,
    });
  });

  test('a throw, a retry and an outcome nobody knows put the row back with the backoff of its first attempt and the error, its secret kept', async (t) => {
    const worker = openWorker(t);
    const ids = await insertNotifications(3);
    const drain = createDrain(byRow(new Map([
      [ids[0], async () => {
        throw new Error('smtp down');
      }],
      [ids[1], async () => ({ status: OUTBOX_OUTCOME.RETRY, error: new Error('451 try again later') })],
      [ids[2], async () => ({ status: 'sent' })],
    ])));

    const atStart = await worker.run(() => now());
    const result = await worker.run(() => drain.drain());
    const atEnd = await worker.run(() => now());
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 3, isFull: true });
    assert.deepEqual(rows.map((row) => [row.status, row.attempts, row.claim_token, row.last_error, row.payload]), [
      [OUTBOX_STATUS.PENDING, 1, null, 'Error::smtp down', PAYLOAD],
      [OUTBOX_STATUS.PENDING, 1, null, 'Error::451 try again later', PAYLOAD],
      [OUTBOX_STATUS.PENDING, 1, null, 'TypeError::processRow(row) resolved with no outcome of OUTBOX_OUTCOME', PAYLOAD],
    ]);
    rows.forEach((row) => {
      const [fromMs, toMs] = [row.next_attempt_at - atStart, row.next_attempt_at - atEnd];

      assert.ok(fromMs >= FIRST_STEP_MS * (1 - WORKER.backoffSpread) - 1 && toMs <= FIRST_STEP_MS * (1 + WORKER.backoffSpread) + 1, `${fromMs}, ${toMs} ms`);
    });
  });

  test('a failure at the last attempt fails the row with an alert of the queue, its type, channel and cause, and erases the secret', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const worker = openWorker(t, { receiver });
    const [id] = await insertNotifications(1);
    const drain = createDrain(async () => {
      throw new Error('mailbox unavailable');
    });

    await testDb.readRows('UPDATE notifications SET attempts = :attempts WHERE id = :id', { id, attempts: WORKER.maxAttempts - 1 });
    await worker.run(() => drain.drain());

    const [message] = receiver.requests.map((request) => request.body);

    assert.deepEqual(pick(await readRow(NOTIFICATIONS, id), ['status', 'attempts', 'last_error', 'payload', 'claim_token']), {
      status: OUTBOX_STATUS.FAILED,
      attempts: WORKER.maxAttempts,
      last_error: 'Error::mailbox unavailable',
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
    });
    assert.deepEqual(readTitles(receiver), ['Notification failed']);
    assert.deepEqual(pick(readBlock(message, 'Error'), ['message', 'table', 'id', 'type', 'channel', 'attempts']), {
      message: 'An outbox row failed its last attempt',
      table: 'notifications',
      id,
      type: TYPE,
      channel: CHANNEL,
      attempts: WORKER.maxAttempts,
    });
    assert.equal(readBlock(message, 'Error').cause.message, 'mailbox unavailable');
  });

  test('a row taken from its claim meanwhile is left to its new holder with a warning, and the drain goes on with the next', async (t) => {
    const sink = createLogSink();
    const worker = openWorker(t, { sink });
    const ids = await insertNotifications(2);
    const holder = uuidv7();
    const drain = createDrain(byRow(new Map([
      [ids[0], async (row) => {
        await testDb.readRows('UPDATE notifications SET claim_token = :holder WHERE id = :id', { holder, id: row.id });

        return succeed();
      }],
      [ids[1], succeed],
    ])));

    await staggerDue(NOTIFICATIONS, ids);

    const result = await worker.run(() => drain.drain());
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 2 });
    assert.deepEqual(rows.map((row) => [row.status, row.claim_token]), [[OUTBOX_STATUS.PROCESSING, holder], [OUTBOX_STATUS.SENT, null]]);
    assert.deepEqual(findLogLines(sink, CLAIM_LOST_MESSAGE).map((line) => line.outbox), [{ table: 'notifications', id: ids[0] }]);
  });

  test('a task ends as done the same way', async (t) => {
    const worker = openWorker(t);
    const [id] = await testDb.run(() => withTransaction(() => Promise.all([insertOutboxRow(TASKS, {
      userId: user.id,
      type: TASK_TYPE,
      payload: { secret: 'x', pictureUrl: 'https://example.com/a.png' },
    })])));
    const drain = createDrain(succeed, { queue: TASKS, filter: TASK_FILTER });

    await worker.run(() => drain.drain());

    const stored = await readRow(TASKS, id);

    assert.deepEqual([stored.status, stored.payload, stored.done_at instanceof Date], [OUTBOX_STATUS.DONE, { pictureUrl: 'https://example.com/a.png' }, true]);
  });
});

describe('createOutboxDrain: a row cancelled while a worker held it', { skip: testDb.skip }, () => {
  const QUEUES = [
    [NOTIFICATIONS, FILTER, { type: TYPE, channel: CHANNEL, payload: PAYLOAD }, PUBLIC_PAYLOAD],
    [TASKS, TASK_FILTER, { type: TASK_TYPE, payload: TASK_PAYLOAD }, TASK_PUBLIC_PAYLOAD],
  ];

  QUEUES.forEach(([queue, filter, row, publicPayload]) => {
    test(`of the ${queue.table}, a row cancelOutboxRow() marks while processRow holds it goes back as that attempt fails, its secret kept, and its next claim cancels it with the reason of the mark and erases the secret, processRow never called again`, async (t) => {
      const worker = openWorker(t);
      const dedupKey = `${queue.table}:${uuidv7()}`;
      const id = await testDb.run(() => withTransaction(() => insertOutboxRow(queue, { ...row, userId: user.id, dedupKey })));
      const processRow = t.mock.fn(async () => {
        await testDb.run(() => withTransaction(() => cancelOutboxRow(queue, { dedupKey, reason: CANCEL_REASON })));

        return { status: OUTBOX_OUTCOME.RETRY, error: new Error(RETRY_ERROR) };
      });
      const drain = createDrain(processRow, { queue, filter });

      const first = await worker.run(() => drain.drain());
      const failed = await readRow(queue, id);

      await staggerDue(queue, [id]);

      const second = await worker.run(() => drain.drain());
      const cancelled = await readRow(queue, id);

      assert.deepEqual([first, second], [{ ...NOTHING_DONE, processedCount: 1 }, { ...NOTHING_DONE, processedCount: 1 }]);
      assert.equal(processRow.mock.callCount(), 1);
      assert.deepEqual(pick(failed, ['status', 'attempts', 'last_error', 'payload']), {
        status: OUTBOX_STATUS.PENDING,
        attempts: 1,
        last_error: `Error::${RETRY_ERROR}`,
        payload: { ...row.payload, cancelReason: CANCEL_REASON },
      });
      assert.deepEqual(pick(cancelled, ['status', 'attempts', 'last_error', 'payload', 'claim_token', queue.successAtColumn]), {
        status: OUTBOX_STATUS.CANCELLED,
        attempts: 2,
        last_error: CANCEL_REASON,
        payload: { ...publicPayload, cancelReason: CANCEL_REASON },
        claim_token: null,
        [queue.successAtColumn]: null,
      });
    });
  });
});

describe('createOutboxDrain: what it claims and when it stops', { skip: testDb.skip }, () => {
  test('never claims a row of a type it was not given: the row waits for a worker that knows it', async (t) => {
    const worker = openWorker(t);
    const [known] = await insertNotifications(1);
    const [unknown] = await insertNotifications(1, { type: UNKNOWN_TYPE });
    const processRow = t.mock.fn(succeed);

    await worker.run(() => createDrain(processRow).drain());

    const [knownRow, unknownRow] = await readRows(NOTIFICATIONS, [known, unknown]);

    assert.deepEqual(processRow.mock.calls.map((call) => call.arguments[0].id), [known]);
    assert.equal(knownRow.status, OUTBOX_STATUS.SENT);
    assert.deepEqual([unknownRow.status, unknownRow.attempts, unknownRow.claim_token], [OUTBOX_STATUS.PENDING, 0, null]);
  });

  test('takes one claim a call and tells whether it came back full: the worker drains the queue again after the other one', async (t) => {
    const worker = openWorker(t);
    const ids = await insertNotifications(7);
    const processRow = t.mock.fn(succeed);
    const drain = createDrain(processRow);

    const results = [await worker.run(() => drain.drain()), await worker.run(() => drain.drain()), await worker.run(() => drain.drain())];
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(results, [
      { ...NOTHING_DONE, processedCount: 3, isFull: true },
      { ...NOTHING_DONE, processedCount: 3, isFull: true },
      { ...NOTHING_DONE, processedCount: 1 },
    ]);
    assert.equal(processRow.mock.callCount(), 7);
    rows.forEach((row) => assert.deepEqual([row.status, row.attempts], [OUTBOX_STATUS.SENT, 1]));
  });

  test('takes back a row whose lease has ended before it claims, with the backoff of its attempt, and counts it', async (t) => {
    const worker = openWorker(t);
    const [id] = await insertNotifications(1);
    const processRow = t.mock.fn(succeed);

    await testDb.readRows(
      'UPDATE notifications SET status = :status, claim_token = :token, attempts = 1, next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :seconds SECOND WHERE id = :id',
      {
        id,
        status: OUTBOX_STATUS.PROCESSING,
        token: uuidv7(),
        seconds: SKEW_SECONDS + 1,
      },
    );

    const result = await worker.run(() => createDrain(processRow).drain());
    const stored = await readRow(NOTIFICATIONS, id);

    assert.deepEqual(result, { ...NOTHING_DONE, recoveredCount: 1 });
    assert.equal(processRow.mock.callCount(), 0);
    assert.deepEqual([stored.status, stored.claim_token, stored.attempts, stored.last_error], [OUTBOX_STATUS.PENDING, null, 1, 'lease expired']);
  });

  test('gives back the untried rows of its claim once its signal is aborted, and claims nothing after them', async (t) => {
    const worker = openWorker(t);
    const ids = await insertNotifications(4);
    const controller = new AbortController();
    const processRow = t.mock.fn(async () => {
      controller.abort();

      return succeed();
    });

    await staggerDue(NOTIFICATIONS, ids);

    const result = await worker.run(() => createDrain(processRow).drain({ signal: controller.signal }));
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 1, releasedCount: 2 });
    assert.equal(processRow.mock.callCount(), 1);
    assert.deepEqual(rows.map((row) => [row.status, row.attempts, row.claim_token]), [
      [OUTBOX_STATUS.SENT, 1, null],
      [OUTBOX_STATUS.PENDING, 0, null],
      [OUTBOX_STATUS.PENDING, 0, null],
      [OUTBOX_STATUS.PENDING, 0, null],
    ]);
  });

  test('claims nothing with a signal aborted before it starts', async (t) => {
    const worker = openWorker(t);
    const [id] = await insertNotifications(1);
    const processRow = t.mock.fn(succeed);

    const result = await worker.run(() => createDrain(processRow).drain({ signal: AbortSignal.abort() }));

    assert.deepEqual(result, NOTHING_DONE);
    assert.equal(processRow.mock.callCount(), 0);
    assert.equal((await readRow(NOTIFICATIONS, id)).status, OUTBOX_STATUS.PENDING);
  });

  test('gives back the rest of its claim once a row taken up then would have less of the lease left than readLastRowLeaseMs() gives', async (t) => {
    const worker = openWorker(t, { worker: { lease: SHORT_LEASE } });
    const ids = await insertNotifications(3);
    const processRow = t.mock.fn(async () => {
      await sleep(PAST_TAKE_UP_MS);

      return succeed();
    });

    await staggerDue(NOTIFICATIONS, ids);

    const result = await worker.run(() => createDrain(processRow).drain());
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 1, releasedCount: 2 });
    assert.deepEqual(rows.map((row) => [row.status, row.attempts]), [[OUTBOX_STATUS.SENT, 1], [OUTBOX_STATUS.PENDING, 0], [OUTBOX_STATUS.PENDING, 0]]);
  });
});

describe('createOutboxDrain: a success it cannot record', { skip: testDb.skip }, () => {
  test('keeps the row claimed and in hand with its delivery, alerts once, never does it again, and the next drain that reaches the database records it with that delivery', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const receiver = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const worker = openWorker(t, { receiver, sink, db: LOCK_WAIT });
    const ids = await insertNotifications(2);
    const processRow = t.mock.fn(async (row) => {
      if (row.id !== ids[0]) {
        return succeed();
      }

      await keeper.holdRow(NOTIFICATIONS.table, row.id);

      return deliver();
    });
    const drain = createDrain(processRow);

    await staggerDue(NOTIFICATIONS, ids);

    const first = await worker.run(() => drain.drain());
    const [held, untried] = await readRows(NOTIFICATIONS, ids);
    const second = await worker.run(() => drain.drain());
    const stillHeld = await readRow(NOTIFICATIONS, ids[0]);

    await keeper.release();

    const third = await worker.run(() => drain.drain());
    const rows = await readRows(NOTIFICATIONS, ids);

    assert.deepEqual(first, {
      ...NOTHING_DONE, processedCount: 1, releasedCount: 1, unrecordedCount: 1,
    });
    assert.deepEqual([held.status, held.attempts, held.sent_at, held.payload, held.provider], [OUTBOX_STATUS.PROCESSING, 1, null, PAYLOAD, null]);
    assert.match(held.claim_token, /^[0-9a-f-]{36}$/);
    assert.deepEqual([untried.status, untried.attempts, untried.claim_token], [OUTBOX_STATUS.PENDING, 0, null]);
    assert.deepEqual(second, { ...NOTHING_DONE, processedCount: 1, unrecordedCount: 1 });
    assert.deepEqual([stillHeld.status, stillHeld.claim_token, stillHeld.provider], [OUTBOX_STATUS.PROCESSING, held.claim_token, null]);
    assert.deepEqual(third, NOTHING_DONE);
    assert.deepEqual(rows.map((row) => [row.status, row.payload, row.claim_token, row.provider, row.provider_message_id]), [
      [OUTBOX_STATUS.SENT, PUBLIC_PAYLOAD, null, DELIVERY.provider, DELIVERY.providerMessageId],
      [OUTBOX_STATUS.SENT, PUBLIC_PAYLOAD, null, null, null],
    ]);
    assert.deepEqual(processRow.mock.calls.map((call) => call.arguments[0].id), ids);
    assert.deepEqual(readTitles(receiver), ['Notification was done but not recorded']);
    assert.deepEqual(pick(readBlock(receiver.requests[0].body, 'Error'), ['message', 'table', 'id']), { message: UNRECORDED_MESSAGE, table: 'notifications', id: ids[0] });
    assert.deepEqual(findLogLines(sink, UNRECORDED_MESSAGE).map((line) => [line.outbox, line.err.code]), [[{ table: 'notifications', id: ids[0] }, 'ER_LOCK_WAIT_TIMEOUT']]);
    assert.equal(findLogLines(sink, FLUSH_FAILED_MESSAGE).length, 1);
  });
});

describe('createOutboxDrain: a cancel it cannot record', { skip: testDb.skip }, () => {
  test('leaves the row claimed until its lease ends with a line of the log, and gives back the rest of its claim untried', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const sink = createLogSink();
    const worker = openWorker(t, { sink, db: LOCK_WAIT });
    const ids = await insertNotifications(2);
    const processRow = t.mock.fn(async (row) => {
      await keeper.holdRow(NOTIFICATIONS.table, row.id);

      return { status: OUTBOX_OUTCOME.CANCELLED, reason: 'user-gone' };
    });

    await staggerDue(NOTIFICATIONS, ids);

    const result = await worker.run(() => createDrain(processRow).drain());
    const [held, untried] = await readRows(NOTIFICATIONS, ids);

    await keeper.release();

    assert.deepEqual(result, { ...NOTHING_DONE, processedCount: 1, releasedCount: 1 });
    assert.deepEqual(processRow.mock.calls.map((call) => call.arguments[0].id), [ids[0]]);
    assert.deepEqual([held.status, held.attempts, held.last_error, held.payload], [OUTBOX_STATUS.PROCESSING, 1, null, PAYLOAD]);
    assert.match(held.claim_token, /^[0-9a-f-]{36}$/);
    assert.deepEqual([untried.status, untried.attempts, untried.claim_token], [OUTBOX_STATUS.PENDING, 0, null]);
    assert.deepEqual(findLogLines(sink, RECORD_FAILED_MESSAGE).map((line) => [line.outbox, line.err.code]), [[{ table: 'notifications', id: ids[0] }, 'ER_LOCK_WAIT_TIMEOUT']]);
  });
});
