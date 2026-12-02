import { createConfig } from '#config/index.js';
import { assertRealtimeConfig, readReplayOverlapMs } from '#core/realtime/settings.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// nginx cuts an answer that writes nothing for this long (proxy_read_timeout), and most proxies wait no longer.
const PROXY_READ_TIMEOUT_MS = 60_000;

const DEFAULT_OVERLAP_MS = 35_000;
const TEST_OVERLAP_MS = 15_000;

function buildConfig() {
  return createConfig(createTestEnv());
}

describe('config.realtime', () => {
  test('is frozen and passes the check of the plugin of the streams', () => {
    const config = buildConfig();

    assert.ok(isDeepFrozen(config.realtime));
    assert.equal(assertRealtimeConfig(config), true);
    assert.equal(assertRealtimeConfig(createTestConfig()), true);
  });

  test('sends a heartbeat down a stream well before a proxy cuts an answer that is silent', () => {
    const heartbeatMs = convertStringToMs(buildConfig().realtime.heartbeatInterval);

    assert.ok(heartbeatMs > 0 && heartbeatMs < PROXY_READ_TIMEOUT_MS, String(heartbeatMs));
  });

  test('ends its streams at a shutdown before the closing plugin cuts what is still open', () => {
    const { realtime, app } = buildConfig();

    assert.ok(convertStringToMs(realtime.closeTimeout) < convertStringToMs(app.closeTimeout));
  });

  test('limits the opens of a stream by a preset of its own, below the quota of a user', () => {
    const { routes, tiers } = buildConfig().rateLimit;

    assert.deepEqual(routes.stream, { max: 30, window: '1m' });
    assert.ok(routes.stream.max < tiers.user.max);
  });

  test('reads a row back as far as a transaction may hold it and the clock of the database may step: 35 s, 15 s in the tests', () => {
    assert.equal(readReplayOverlapMs(buildConfig()), DEFAULT_OVERLAP_MS);
    assert.equal(readReplayOverlapMs(createTestConfig()), TEST_OVERLAP_MS);
  });
});
