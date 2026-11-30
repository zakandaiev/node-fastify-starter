import { HEALTH_CHECK, HEALTH_CHECK_STATUS, HEALTH_STATUS } from '#enums/health.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('HEALTH_CHECK', () => {
  test('names the health checks, each name a segment of the path of its route and in upper case with an underscore for the dash', () => {
    assert.deepEqual(HEALTH_CHECK, {
      MARIADB: 'mariadb',
      REDIS: 'redis',
      CACHE_REDIS: 'cache-redis',
      MIGRATION: 'migration',
      SCHEDULER: 'scheduler',
    });
    assert.ok(Object.isFrozen(HEALTH_CHECK));
    Object.entries(HEALTH_CHECK).forEach(([name, check]) => {
      assert.equal(name, check.replaceAll('-', '_').toUpperCase());
      assert.equal(encodeURIComponent(check), check);
    });
  });
});

describe('HEALTH_CHECK_STATUS', () => {
  test('names what one check ends with, each name being its value in upper case', () => {
    assert.deepEqual(HEALTH_CHECK_STATUS, { READY: 'ready', DOWN: 'down', TIMEOUT: 'timeout' });
    assert.ok(Object.isFrozen(HEALTH_CHECK_STATUS));
    Object.entries(HEALTH_CHECK_STATUS).forEach(([name, status]) => assert.equal(name, status.toUpperCase()));
  });
});

describe('HEALTH_STATUS', () => {
  test('names the state of the whole process, each name being its value in upper case', () => {
    assert.deepEqual(HEALTH_STATUS, { HEALTHY: 'healthy', DEGRADED: 'degraded', UNHEALTHY: 'unhealthy' });
    assert.ok(Object.isFrozen(HEALTH_STATUS));
    Object.entries(HEALTH_STATUS).forEach(([name, status]) => assert.equal(name, status.toUpperCase()));
  });
});
