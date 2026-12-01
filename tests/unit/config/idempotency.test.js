import { createConfig } from '#config/index.js';
import { assertIdempotencyConfig } from '#core/idempotency/index.js';
import { createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('config.idempotency', () => {
  test('replays an answer for an hour, holds a key for two minutes, above two transactions, and keeps up to a thousand keys in memory without Redis', () => {
    const { idempotency, db } = createConfig(createTestEnv());

    assert.deepEqual(idempotency, {
      ttl: '1h',
      lease: '2m',
      retryAfter: '1s',
      keyMaxLength: 255,
      answerMaxBytes: 16 * 1024,
      memoryMaxEntries: 1000,
    });
    assert.ok(isDeepFrozen(idempotency));
    assert.equal(assertIdempotencyConfig(idempotency, db), true);
  });
});
