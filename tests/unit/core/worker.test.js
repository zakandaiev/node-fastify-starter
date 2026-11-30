import { createContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import { createLogger } from '#core/logger/index.js';
import { readLastRowLeaseMs } from '#core/outbox/drain.js';
import { assertWorkerConfig, startWorker } from '#core/worker/index.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { convertMsToString, convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const DURATION_KEYS = Object.freeze(['pollInterval', 'lease', 'clockSkew', 'stuckAfter', 'cacheRetryInterval', 'stopTimeout']);
const UNREADABLE_DURATIONS = Object.freeze(['0s', '1 minute', undefined, 15]);
const LEASE = '40s';

function configWith({ worker = {}, notification = {}, db = {} } = {}) {
  return createTestConfig({ worker, notification, db });
}

function assertRefused(sections, message) {
  assert.throws(() => assertWorkerConfig(configWith(sections)), { name: 'TypeError', message }, JSON.stringify(sections));
}

describe('assertWorkerConfig', () => {
  test('takes the config of the app', () => {
    assert.equal(assertWorkerConfig(createTestConfig()), true);
  });

  test('requires the result of createConfig()', () => {
    const { worker, notification } = createTestConfig();

    [undefined, {}, { worker: {} }, { notification: {} }, { worker, notification }].forEach((config) => {
      assert.throws(() => assertWorkerConfig(config), /requires the result of createConfig\(\)/);
    });
  });

  test('refuses a duration of the worker or a channel timeout nobody can read, and one of zero', () => {
    DURATION_KEYS.forEach((key) => UNREADABLE_DURATIONS.forEach((value) => {
      assert.throws(() => assertWorkerConfig(configWith({ worker: { [key]: value } })), TypeError, `${key}: ${value}`);
    }));
    UNREADABLE_DURATIONS.forEach((value) => {
      assert.throws(() => assertWorkerConfig(configWith({ notification: { channelTimeout: value } })), TypeError, String(value));
    });
    assertRefused({ worker: { pollInterval: '0s' } }, /config\.worker requires pollInterval, lease, clockSkew, stuckAfter, cacheRetryInterval, stopTimeout to be above zero/);
    assertRefused({ notification: { channelTimeout: '0s' } }, /config\.notification requires channelTimeout to be above zero/);
  });

  test('refuses a batch or a number of attempts that is not a positive integer', () => {
    [0, -1, 1.5, '10', null].forEach((value) => {
      assertRefused({ worker: { batchSize: value } }, /config\.worker requires batchSize, maxAttempts to be positive integers/);
      assertRefused({ worker: { maxAttempts: value } }, /config\.worker requires batchSize, maxAttempts to be positive integers/);
    });
  });

  test('refuses a backoff that is not a non-empty list of durations above zero', () => {
    [[], ['1m', '0s'], ['1 minute'], '1m', null].forEach((backoff) => {
      assertRefused({ worker: { backoff } }, /config\.worker requires backoff to be a non-empty list of durations above zero/);
    });
    assert.equal(assertWorkerConfig(configWith({ worker: { backoff: ['0.002s'], clockSkew: '0.001s' } })), true);
  });

  test('takes a spread from 0 up to, not including, 1', () => {
    [-0.1, 1, 1.5, Number.NaN, '0.2', null].forEach((backoffSpread) => {
      assertRefused({ worker: { backoffSpread } }, /config\.worker requires backoffSpread to be at least 0 and below 1/);
    });
    [0, 0.2, 0.99].forEach((backoffSpread) => {
      assert.equal(assertWorkerConfig(configWith({ worker: { backoffSpread } })), true);
    });
  });

  test('requires a step back of the clock of the database shorter than the first step of the backoff', () => {
    assertRefused({ worker: { clockSkew: '1m', backoff: ['1m', '5m'] } }, /config\.worker requires clockSkew to be shorter than the first step of backoff/);
    assertRefused({ worker: { clockSkew: '2m', backoff: ['1m'] } }, /clockSkew to be shorter/);
    assert.equal(assertWorkerConfig(configWith({ worker: { clockSkew: '59.999s', backoff: ['1m'] } })), true);
  });

  test('requires a channel timeout below what the row a drain takes up last has left of its lease', () => {
    const lastRowMs = readLastRowLeaseMs(convertStringToMs(LEASE));

    assertRefused({ worker: { lease: LEASE }, notification: { channelTimeout: convertMsToString(lastRowMs) } }, /config\.worker requires lease to leave the row a drain takes up last more than config\.notification\.channelTimeout/);
    assertRefused({ worker: { lease: LEASE }, notification: { channelTimeout: LEASE } }, /lease to leave the row a drain takes up last/);
    assert.equal(assertWorkerConfig(configWith({ worker: { lease: LEASE }, notification: { channelTimeout: convertMsToString(lastRowMs - 1) } })), true);
  });

  test('requires a stop to wait longer than a transaction may take: a batch under way ends before the database closes', () => {
    const message = /^config\.worker requires stopTimeout to be longer than config\.db\.transactionTimeout: a batch under way must end before the database closes under it$/;

    assertRefused({ worker: { stopTimeout: '30s' }, db: { transactionTimeout: '30s' } }, message);
    assertRefused({ worker: { stopTimeout: '20s' }, db: { transactionTimeout: '30s' } }, message);
    assert.equal(assertWorkerConfig(configWith({ worker: { stopTimeout: '30.001s' }, db: { transactionTimeout: '30s' } })), true);
  });
});

describe('startWorker', () => {
  test('requires the context of a worker with its database, and checks its config before it starts anything', (t) => {
    const config = createTestConfig();
    const log = createLogger(config.logger);
    const db = createDb(config.db);

    t.after(() => db.close());

    [undefined, {}, createContext({ config, log })].forEach((context) => {
      assert.throws(() => startWorker(context), /startWorker\(context\) requires the context of the worker, with its database/);
    });
    assert.throws(() => startWorker(createContext({ config: configWith({ worker: { batchSize: 0 } }), log, db })), /batchSize, maxAttempts/);
  });
});
