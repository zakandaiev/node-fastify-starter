import { assertRealtimeConfig } from '#core/realtime/settings.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

function withRealtime(realtime, app = {}) {
  const config = createTestConfig();

  return { ...config, app: { ...config.app, ...app }, realtime: { ...config.realtime, ...realtime } };
}

function withSocket(socket) {
  return withRealtime({ socket: { ...createTestConfig().realtime.socket, ...socket } });
}

function assertRefused(config, message) {
  assert.throws(() => assertRealtimeConfig(config), { name: 'TypeError', message });
}

describe('assertRealtimeConfig', () => {
  test('requires the whole config', () => {
    assert.throws(() => assertRealtimeConfig(), { name: 'TypeError', message: /requires the result of createConfig/ });
    assert.throws(() => assertRealtimeConfig({ realtime: {} }), { name: 'TypeError' });
  });

  test('refuses a duration that is not above zero or nobody can read', () => {
    ['heartbeatInterval', 'reconnectDelay', 'closeReconnectWindow', 'catchUpInterval', 'closeTimeout'].forEach((key) => {
      [['0s'], ['-1s'], ['25'], [25]].forEach(([value]) => {
        assert.throws(() => assertRealtimeConfig(withRealtime({ [key]: value })), { name: 'TypeError' }, `${key} ${value}`);
      });
    });
  });

  test('refuses a count that is no positive integer', () => {
    ['replayMaxRows', 'catchUpBatchSize', 'dbConcurrency', 'maxConnections', 'maxConnectionsPerUser', 'maxBufferedBytes'].forEach((key) => {
      [0, -1, 1.5, '10'].forEach((value) => {
        assertRefused(withRealtime({ [key]: value }), /to be positive integers/);
      });
    });
  });

  test('refuses a spread that spread() would not take', () => {
    ['reconnectSpread', 'catchUpSpread'].forEach((key) => {
      [-0.1, 1, 1.5, '0.2'].forEach((value) => {
        assertRefused(withRealtime({ [key]: value }), /to be at least 0 and below 1/);
      });
    });
    assert.equal(assertRealtimeConfig(withRealtime({ reconnectSpread: 0, catchUpSpread: 0 })), true);
  });

  test('refuses more streams for one user than for the whole process', () => {
    assertRefused(withRealtime({ maxConnections: 5, maxConnectionsPerUser: 6 }), /maxConnectionsPerUser to be at most maxConnections/);
    assert.equal(assertRealtimeConfig(withRealtime({ maxConnections: 5, maxConnectionsPerUser: 5 })), true);
  });

  test('refuses a close of the streams that would not end before the closing plugin cuts them', () => {
    assertRefused(withRealtime({ closeTimeout: '5s' }, { closeTimeout: '5s' }), /closeTimeout to be shorter than config.app.closeTimeout/);
    assertRefused(withRealtime({ closeTimeout: '6s' }, { closeTimeout: '5s' }), /closeTimeout to be shorter/);
  });

  test('refuses a section of the sockets that is no object', () => {
    [undefined, null, '16384', [], new Map()].forEach((socket) => {
      assertRefused(withRealtime({ socket }), /requires socket to be an object/);
    });
  });

  test('refuses a size or a count of the messages of a socket that is no positive integer: its bytes, fragments, unparsed chunks and messages', () => {
    ['maxMessageBytes', 'maxFragments', 'maxBufferedChunks', 'maxMessages'].forEach((key) => {
      [0, -1, 1.5, '10', undefined].forEach((value) => {
        assertRefused(withSocket({ [key]: value }), /config.realtime.socket requires maxMessageBytes, maxFragments, maxBufferedChunks, maxMessages to be positive integers/);
      });
    });
  });

  test('refuses a window of the messages of a socket that is not above zero or nobody can read', () => {
    ['0s', '-1s', '10', 10, undefined].forEach((messageWindow) => {
      assert.throws(() => assertRealtimeConfig(withSocket({ messageWindow })), { name: 'TypeError' }, String(messageWindow));
    });
    assertRefused(withSocket({ messageWindow: '0s' }), /config.realtime.socket requires messageWindow to be above zero/);
  });

  test('takes a section of the sockets other than the default', () => {
    assert.equal(assertRealtimeConfig(withSocket({
      maxMessageBytes: 1,
      maxFragments: 1,
      maxBufferedChunks: 1,
      maxMessages: 1,
      messageWindow: '1m',
    })), true);
  });
});
