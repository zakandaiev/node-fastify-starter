import { createConfig } from '#config/index.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { JOB } from '#enums/job.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs } from '#utils/date.js';
import { spread } from '#utils/random.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const DURATION_KEYS = ['pollInterval', 'lease', 'clockSkew', 'stuckAfter', 'cacheRetryInterval', 'stopTimeout'];
const COUNT_KEYS = ['batchSize', 'maxAttempts'];

// DNS, the connection, the greeting, EHLO, STARTTLS with its handshake, EHLO again, AUTH, MAIL FROM, RCPT TO, DATA and
// the message: the steps of one send by SMTP, each waiting up to config.notification.channelTimeout.
const SEND_STEPS = 11;

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

function toMs(durations) {
  return durations.map((duration) => convertStringToMs(duration));
}

describe('config.worker', () => {
  test('has no health server without APP_HEALTH_PORT, and one on the port it is given', () => {
    assert.equal(buildConfig().worker.healthPort, null);
    assert.equal(createTestConfig().worker.healthPort, null);
    assert.equal(buildConfig({ APP_HEALTH_PORT: '8081' }).worker.healthPort, 8081);
  });

  test('keeps its durations as text with a unit, each above zero, and its counts as positive integers', () => {
    const { worker } = buildConfig();

    DURATION_KEYS.forEach((key) => assert.ok(convertStringToMs(worker[key]) > 0, key));
    COUNT_KEYS.forEach((key) => assert.ok(Number.isSafeInteger(worker[key]) && worker[key] > 0, key));
  });

  test('waits after a failed attempt at least as long as after the one before it, each wait a duration above zero', () => {
    const waits = toMs(buildConfig().worker.backoff);

    assert.ok(waits.length > 0);
    waits.forEach((wait, index) => {
      assert.ok(wait > 0, String(index));
      assert.ok(index === 0 || wait >= waits[index - 1], String(index));
    });
  });

  test('moves a wait by a share of it that spread() takes: from zero up to, not including, the whole wait', () => {
    const { backoff, backoffSpread } = buildConfig().worker;

    assert.ok(backoffSpread >= 0 && backoffSpread < 1, String(backoffSpread));
    toMs(backoff).forEach((wait) => {
      const moved = spread(wait, backoffSpread);

      assert.ok(moved >= wait * (1 - backoffSpread) && moved <= wait * (1 + backoffSpread), String(moved));
    });
  });

  test('lets the row a drain takes up last end its send before its lease does, whatever each step waits', () => {
    const { worker, notification } = buildConfig();

    assert.ok(readLastRowLeaseMs(convertStringToMs(worker.lease)) >= SEND_STEPS * convertStringToMs(notification.channelTimeout));
  });

  test('reports a row as stuck only after it has waited longer than a poll, and leaves the look for such a row to the schedule', () => {
    const { worker, schedule } = buildConfig();

    assert.ok(convertStringToMs(worker.stuckAfter) > convertStringToMs(worker.pollInterval));
    assert.equal(Object.hasOwn(worker, 'stuckCheckInterval'), false);
    assert.ok(Object.hasOwn(schedule.jobs, JOB.OUTBOX_STUCK_CHECK));
  });

  test('waits at its stop for the scheduler and the loop longer than a transaction may take, then closes the database under what hangs', () => {
    const { worker, db } = buildConfig();

    assert.ok(convertStringToMs(worker.stopTimeout) > convertStringToMs(db.transactionTimeout));
  });

  test('is frozen with its list of waits, and a test replaces one value of it', () => {
    const { worker } = buildConfig();
    const overridden = createTestConfig({ worker: { lease: '1s' } });

    assert.ok(isDeepFrozen(worker));
    assert.equal(overridden.worker.lease, '1s');
    assert.equal(overridden.worker.pollInterval, worker.pollInterval);
    assert.deepEqual(overridden.worker.backoff, worker.backoff);
  });
});
