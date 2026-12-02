import { REALTIME_EVENT } from '#enums/realtime-event.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('REALTIME_EVENT', () => {
  test('names the events a stream sends, each name being its value in upper case', () => {
    assert.deepEqual(REALTIME_EVENT, { NOTIFICATION: 'notification', RESET: 'reset', CLOSE: 'close' });
    assert.ok(Object.isFrozen(REALTIME_EVENT));
    Object.entries(REALTIME_EVENT).forEach(([name, event]) => assert.equal(name, event.toUpperCase()));
  });

  test('takes none of the names an EventSource dispatches by itself', () => {
    ['open', 'message', 'error'].forEach((name) => assert.ok(!Object.values(REALTIME_EVENT).includes(name), name));
  });
});
