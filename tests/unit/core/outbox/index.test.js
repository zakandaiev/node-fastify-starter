import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  claimRows,
  completeRow,
  findStuckRow,
  insertOutboxRow,
  OUTBOX_DEDUP_KEY_MAX_LENGTH,
  readBackoffDelay,
  recoverRows,
  releaseRows,
  retryRow,
  wakeWorkers,
} from '#core/outbox/index.js';
import { assertOutboxQueue, OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownDb } from '#root/tests/helper/db.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SAMPLES = 200;

// A delay is rounded to a whole millisecond.
const ROUNDING_MS = 1;

const BACKOFF = Object.freeze(['1m', '5m', '15m']);
const SPREAD = 0.2;

const FILTER = Object.freeze({ types: ['user.welcome'], channels: ['email'] });
const CLAIMED_ROW = Object.freeze({ id: uuidv7(), claimToken: uuidv7() });

function openContext(sections = {}) {
  const config = createTestConfig(sections);

  return createContext({ config, log: createLogger(config.logger) });
}

function runPlain(fn, sections) {
  return runInContext(openContext(sections), fn);
}

function readBounds(step) {
  const stepMs = convertStringToMs(step);

  return [Math.floor(stepMs * (1 - SPREAD)) - ROUNDING_MS, Math.ceil(stepMs * (1 + SPREAD)) + ROUNDING_MS];
}

describe('OUTBOX_QUEUE', () => {
  test('names the notifications and the tasks, each frozen, each with its own success status and the column of its moment', () => {
    assert.ok(Object.isFrozen(OUTBOX_QUEUE));
    assert.deepEqual(Object.keys(OUTBOX_QUEUE), ['NOTIFICATIONS', 'TASKS']);
    Object.values(OUTBOX_QUEUE).forEach((queue) => assert.ok(Object.isFrozen(queue)));
    assert.deepEqual(
      Object.values(OUTBOX_QUEUE).map((queue) => [queue.table, queue.successStatus, queue.successAtColumn, queue.hasChannel]),
      [['notifications', OUTBOX_STATUS.SENT, 'sent_at', true], ['tasks', OUTBOX_STATUS.DONE, 'done_at', false]],
    );
  });

  test('assertOutboxQueue takes a queue of OUTBOX_QUEUE by identity and refuses a copy of one, or anything else, by the name of its caller', () => {
    assert.equal(assertOutboxQueue(OUTBOX_QUEUE.TASKS, 'test(queue)'), OUTBOX_QUEUE.TASKS);
    [{ ...OUTBOX_QUEUE.NOTIFICATIONS }, 'notifications', null, undefined].forEach((queue) => {
      assert.throws(() => assertOutboxQueue(queue, 'test(queue)'), { name: 'TypeError', message: 'test(queue) requires a queue of OUTBOX_QUEUE' });
    });
  });
});

describe('readBackoffDelay', () => {
  const worker = { backoff: BACKOFF, backoffSpread: SPREAD };

  test('waits the step of the attempt that failed, moved by up to backoffSpread of itself either way, and repeats the last step after it', () => {
    const delays = runPlain(() => [1, 2, 3, 4, 9].map((attempts) => Array.from({ length: SAMPLES }, () => readBackoffDelay(attempts))), { worker });
    const steps = [...BACKOFF, BACKOFF.at(-1), BACKOFF.at(-1)];

    delays.forEach((samples, index) => {
      const [min, max] = readBounds(steps[index]);

      samples.forEach((delay) => {
        assert.ok(Number.isInteger(delay) && delay >= min && delay <= max, `${delay} ms is outside ${min}..${max} for ${steps[index]}`);
      });
      assert.ok(new Set(samples).size > 1, 'The delays of one step are all the same');
    });
  });

  test('with no spread, waits the step itself', () => {
    const delays = runPlain(() => [1, 2, 3].map((attempts) => readBackoffDelay(attempts)), { worker: { ...worker, backoffSpread: 0 } });

    assert.deepEqual(delays, BACKOFF.map((step) => convertStringToMs(step)));
  });

  test('requires the attempts made, a positive integer, and a context', () => {
    [0, -1, 1.5, '1', null].forEach((attempts) => {
      assert.throws(() => runPlain(() => readBackoffDelay(attempts)), { name: 'TypeError', message: 'readBackoffDelay(attempts) requires the attempts made: a positive integer' });
    });
    assert.throws(() => readBackoffDelay(1), /No active context/);
  });
});

describe('the statements of the outbox: arguments', () => {
  const ROW = Object.freeze({ type: 'user.welcome', channel: 'email', payload: {} });
  const INSERT_TYPE_MESSAGE = /insertOutboxRow\(queue, \{ id, userId, type, channel, payload, dedupKey, isDone \}\) requires a UUID id/;
  const INSERT_PAYLOAD_MESSAGE = /insertOutboxRow\(queue, \{ id, userId, type, channel, payload, dedupKey, isDone \}\) requires payload to be a plain object/;

  test('every one refuses a queue that is not of OUTBOX_QUEUE before it reads anything else', async () => {
    const fake = { ...OUTBOX_QUEUE.NOTIFICATIONS };
    const calls = [
      ['insertOutboxRow', () => insertOutboxRow(fake, ROW)],
      ['claimRows', () => claimRows(fake, { filter: FILTER, limit: 1 })],
      ['recoverRows', () => recoverRows(fake, { filter: FILTER, limit: 1 })],
      ['completeRow', () => completeRow(fake, CLAIMED_ROW, { status: OUTBOX_STATUS.SENT })],
      ['retryRow', () => retryRow(fake, CLAIMED_ROW, { delayMs: 1 })],
      ['releaseRows', () => releaseRows(fake, { ids: [], token: uuidv7() })],
      ['findStuckRow', () => findStuckRow(fake)],
      ['wakeWorkers', () => wakeWorkers(fake)],
    ];

    await Promise.all(calls.map(([name, call]) => assert.rejects(runPlain(call), { name: 'TypeError', message: new RegExp(`^${name}\\(queue.* requires a queue of OUTBOX_QUEUE$`) }, name)));
  });

  test('insertOutboxRow refuses a row that does not fit its queue, before it looks for a transaction', async () => {
    const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;
    const typeRefusals = [
      [NOTIFICATIONS, { ...ROW, id: 'not-a-uuid' }],
      [NOTIFICATIONS, { ...ROW, userId: 'not-a-uuid' }],
      [NOTIFICATIONS, { ...ROW, type: '' }],
      [NOTIFICATIONS, { ...ROW, channel: undefined }],
      [TASKS, { ...ROW }],
    ];
    const payloadRefusals = [
      [NOTIFICATIONS, { ...ROW, payload: [] }],
      [NOTIFICATIONS, { ...ROW, payload: null }],
      [TASKS, { type: 'user.provider_picture', payload: new Date(0) }],
      [NOTIFICATIONS, { ...ROW, dedupKey: '' }],
      [NOTIFICATIONS, { ...ROW, dedupKey: 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH + 1) }],
      [NOTIFICATIONS, { ...ROW, isDone: 'yes' }],
    ];

    await Promise.all([
      ...typeRefusals.map(([queue, row]) => assert.rejects(runPlain(() => insertOutboxRow(queue, row)), INSERT_TYPE_MESSAGE)),
      ...payloadRefusals.map(([queue, row]) => assert.rejects(runPlain(() => insertOutboxRow(queue, row)), INSERT_PAYLOAD_MESSAGE)),
    ]);
  });

  test('insertOutboxRow runs only inside withTransaction(): a row of the outbox commits with the event it is for', async () => {
    const accepted = [
      [OUTBOX_QUEUE.NOTIFICATIONS, { ...ROW, userId: uuidv7(), dedupKey: 'k'.repeat(OUTBOX_DEDUP_KEY_MAX_LENGTH) }],
      [OUTBOX_QUEUE.TASKS, { type: 'user.provider_picture', payload: { pictureUrl: 'https://example.com/a.png' }, channel: null }],
    ];

    await Promise.all(accepted.map(([queue, row]) => assert.rejects(runPlain(() => insertOutboxRow(queue, row)), {
      name: 'Error',
      message: 'insertOutboxRow(queue, { id, userId, type, channel, payload, dedupKey, isDone }) runs inside withTransaction(), with the event the row is for',
    })));
  });

  test('claimRows and recoverRows refuse a filter without the types, a channel list for a queue that has none, and a limit that is not a positive integer', async () => {
    const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;
    const filterRefusals = [
      [NOTIFICATIONS, undefined],
      [NOTIFICATIONS, { channels: ['email'] }],
      [NOTIFICATIONS, { types: ['user.welcome'] }],
      [NOTIFICATIONS, { types: 'user.welcome', channels: ['email'] }],
      [NOTIFICATIONS, { types: [''], channels: ['email'] }],
      [TASKS, { types: ['user.provider_picture'], channels: [] }],
    ];
    const limitRefusals = [0, 1.5, '10', undefined];

    await Promise.all([claimRows, recoverRows].flatMap((call) => [
      ...filterRefusals.map(([queue, filter]) => assert.rejects(runPlain(() => call(queue, { filter, limit: 1 })), /requires filter: the types this process knows/)),
      ...limitRefusals.map((limit) => assert.rejects(runPlain(() => call(TASKS, { filter: { types: ['user.provider_picture'] }, limit })), /requires limit to be a positive integer/)),
    ]));
  });

  test('completeRow, retryRow and releaseRows refuse a row that is not of a claim, a status the queue does not end with, and a delay below zero', async () => {
    const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;

    await Promise.all([
      assert.rejects(runPlain(() => completeRow(NOTIFICATIONS, { id: uuidv7() }, { status: OUTBOX_STATUS.SENT })), /requires a row of claimRows\(\), with its id and claimToken/),
      assert.rejects(runPlain(() => retryRow(NOTIFICATIONS, null, { delayMs: 1 })), /requires a row of claimRows\(\), with its id and claimToken/),
      assert.rejects(runPlain(() => completeRow(NOTIFICATIONS, CLAIMED_ROW, { status: OUTBOX_STATUS.DONE })), /requires status to be sent, cancelled or failed/),
      assert.rejects(runPlain(() => completeRow(TASKS, CLAIMED_ROW, { status: OUTBOX_STATUS.SENT })), /requires status to be done, cancelled or failed/),
      assert.rejects(runPlain(() => completeRow(TASKS, CLAIMED_ROW, { status: OUTBOX_STATUS.PENDING })), /requires status to be done, cancelled or failed/),
      ...[-1, Number.NaN, undefined, '5'].map((delayMs) => assert.rejects(runPlain(() => retryRow(TASKS, CLAIMED_ROW, { delayMs })), /requires delayMs: the milliseconds to wait, not below zero/)),
      ...[{ ids: 'id', token: uuidv7() }, { ids: ['id'], token: uuidv7() }, { ids: [uuidv7()], token: 'token' }].map((claim) => assert.rejects(runPlain(() => releaseRows(TASKS, claim)), /requires the ids of rows of one claim and its token/)),
    ]);
  });

  test('a filter with no type, or no channel, claims and recovers nothing and asks the database nothing', async (t) => {
    const { run } = await createDownDb(t);
    const { NOTIFICATIONS, TASKS } = OUTBOX_QUEUE;
    const claims = await Promise.all([
      run(() => claimRows(NOTIFICATIONS, { filter: { types: [], channels: ['email'] }, limit: 5 })),
      run(() => claimRows(NOTIFICATIONS, { filter: { types: ['user.welcome'], channels: [] }, limit: 5 })),
      run(() => claimRows(TASKS, { filter: { types: [] }, limit: 5 })),
    ]);
    const recovered = await Promise.all([
      run(() => recoverRows(NOTIFICATIONS, { filter: { types: ['user.welcome'], channels: [] }, limit: 5 })),
      run(() => recoverRows(TASKS, { filter: { types: [] }, limit: 5 })),
    ]);

    claims.forEach((claim) => {
      assert.deepEqual(claim.rows, []);
      assert.match(claim.token, /^[0-9a-f-]{36}$/);
    });
    assert.notEqual(claims[0].token, claims[1].token);
    assert.deepEqual(recovered, [0, 0]);
    assert.equal(await run(() => releaseRows(TASKS, { ids: [], token: uuidv7() })), 0);
  });

  test('wakeWorkers gives false without a Redis in the context, and does not throw', async () => {
    assert.equal(await runPlain(() => wakeWorkers(OUTBOX_QUEUE.NOTIFICATIONS)), false);
  });
});
