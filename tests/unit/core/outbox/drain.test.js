import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { createOutboxDrain, OUTBOX_OUTCOME, readLastRowLeaseMs } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readTitles,
} from '#root/tests/helper/alert.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const FILTER = Object.freeze({ types: ['user.welcome'], channels: ['email'] });

const NOTHING_DONE = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});

const DRAIN_FAILED_MESSAGE = 'The outbox could not be drained: the next wake or poll tries again';

function succeed() {
  return { status: OUTBOX_OUTCOME.SUCCESS };
}

async function openDown(t) {
  const receiver = await createAlertReceiver(t, accept);
  const sink = createLogSink();
  const down = await createDownDb(t, {
    env: receiver.env.webhook,
    alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE },
    logger: { level: 'error', stream: sink.stream },
  });

  return { ...down, receiver, sink };
}

describe('OUTBOX_OUTCOME', () => {
  test('names the three outcomes of processRow(row), frozen', () => {
    assert.ok(Object.isFrozen(OUTBOX_OUTCOME));
    assert.deepEqual(OUTBOX_OUTCOME, { SUCCESS: 'success', CANCELLED: 'cancelled', RETRY: 'retry' });
  });
});

describe('readLastRowLeaseMs', () => {
  test('gives the whole milliseconds the row a claim takes up last has left of its lease: above zero and below the lease', () => {
    [1000, 41000, convertStringToMs('10m')].forEach((leaseMs) => {
      const leftMs = readLastRowLeaseMs(leaseMs);

      assert.ok(Number.isInteger(leftMs) && leftMs > 0 && leftMs < leaseMs, `${leftMs} of ${leaseMs} ms`);
    });
  });

  test('requires the lease in milliseconds, above zero', () => {
    [0, -1, Number.NaN, Infinity, '10m', null].forEach((leaseMs) => {
      assert.throws(() => readLastRowLeaseMs(leaseMs), { name: 'TypeError', message: 'readLastRowLeaseMs(leaseMs) requires the lease in milliseconds, above zero' }, String(leaseMs));
    });
  });
});

describe('createOutboxDrain: arguments', () => {
  test('requires a queue of OUTBOX_QUEUE and two functions', () => {
    const SIGNATURE = 'createOutboxDrain(queue, { readFilter, processRow })';

    assert.throws(() => createOutboxDrain({ ...OUTBOX_QUEUE.TASKS }, { readFilter: () => FILTER, processRow: succeed }), { name: 'TypeError', message: `${SIGNATURE} requires a queue of OUTBOX_QUEUE` });
    [{}, { readFilter: () => FILTER }, { processRow: succeed }, { readFilter: FILTER, processRow: succeed }].forEach((options) => {
      assert.throws(() => createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, options), { name: 'TypeError', message: `${SIGNATURE} requires readFilter and processRow to be functions` });
    });
    assert.deepEqual(Object.keys(createOutboxDrain(OUTBOX_QUEUE.TASKS, { readFilter: () => FILTER, processRow: succeed })), ['drain']);
  });

  test('drain() requires a context, and a signal that is an AbortSignal when one is given', async () => {
    const drain = createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter: () => FILTER, processRow: succeed });
    const config = createTestConfig();
    const context = createContext({ config, log: createLogger(config.logger) });

    await assert.rejects(drain.drain(), /No active context/);
    await assert.rejects(runInContext(context, () => drain.drain({ signal: { aborted: false } })), { name: 'TypeError', message: 'drain({ signal }) requires signal to be an AbortSignal' });
  });
});

describe('createOutboxDrain: a database it cannot reach', () => {
  test('ends the drain with a line of the log each time and one alert of the cause, and resolves: the next wake or poll tries again', async (t) => {
    const {
      run, receiver, sink,
    } = await openDown(t);
    const processRow = t.mock.fn(succeed);
    const drain = createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter: () => FILTER, processRow });

    const results = [await run(() => drain.drain()), await run(() => drain.drain())];
    const lines = findLogLines(sink, DRAIN_FAILED_MESSAGE);

    assert.deepEqual(results, [NOTHING_DONE, NOTHING_DONE]);
    assert.equal(processRow.mock.callCount(), 0);
    assert.deepEqual(lines.map((line) => [line.outbox, line.err.code]), [[{ table: 'notifications' }, 'ECONNREFUSED'], [{ table: 'notifications' }, 'ECONNREFUSED']]);
    assert.deepEqual(readTitles(receiver), ['Notification outbox cannot be drained']);
  });

  test('a readFilter that throws ends the drain the same way', async (t) => {
    const { run, receiver, sink } = await openDown(t);
    const drain = createOutboxDrain(OUTBOX_QUEUE.TASKS, {
      readFilter: () => {
        throw new Error('no handlers');
      },
      processRow: succeed,
    });

    assert.deepEqual(await run(() => drain.drain()), NOTHING_DONE);
    assert.deepEqual(findLogLines(sink, DRAIN_FAILED_MESSAGE).map((line) => line.err.message), ['no handlers']);
    assert.deepEqual(readTitles(receiver), ['Task outbox cannot be drained']);
  });

  test('with no type, or no channel, to claim it asks the database nothing and has nothing to report', async (t) => {
    const { run, receiver, sink } = await openDown(t);
    const filters = [{ types: [], channels: ['email'] }, { types: ['user.welcome'], channels: [] }];
    const results = await Promise.all(filters.map((filter) => run(() => createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter: () => filter, processRow: succeed }).drain())));

    assert.deepEqual(results, [NOTHING_DONE, NOTHING_DONE]);
    assert.deepEqual(sink.lines, []);
    assert.deepEqual(receiver.requests, []);
  });
});
