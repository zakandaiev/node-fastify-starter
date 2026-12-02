import { formatServerEvent, SERVER_EVENT_COMMENT } from '#utils/sse.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const NUL = String.fromCharCode(0);

describe('formatServerEvent', () => {
  test('writes the retry, the id, the event and the data of an event, each a field of its own, and ends it with a blank line', () => {
    assert.equal(
      formatServerEvent({
        id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2e',
        event: 'notification',
        data: '{"a":1}',
        retry: 3000,
      }),
      'retry: 3000\nid: 019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2e\nevent: notification\ndata: {"a":1}\n\n',
    );
  });

  test('writes each line of the data as a data field of its own, whatever the line break', () => {
    assert.equal(formatServerEvent({ event: 'x', data: 'a\nb\r\nc\rd' }), 'event: x\ndata: a\ndata: b\ndata: c\ndata: d\n\n');
    assert.equal(formatServerEvent({ data: '' }), 'data: \n\n');
  });

  test('writes a block of an id or a retry alone, which sets them for the stream without an event', () => {
    assert.equal(formatServerEvent({ id: 'a' }), 'id: a\n\n');
    assert.equal(formatServerEvent({ retry: 0 }), 'retry: 0\n\n');
    assert.equal(formatServerEvent({ retry: 1500, id: 'a' }), 'retry: 1500\nid: a\n\n');
  });

  test('writes an empty id, which clears the last id of the browser', () => {
    assert.equal(formatServerEvent({ id: '', event: 'reset', data: '{}' }), 'id: \nevent: reset\ndata: {}\n\n');
  });

  test('refuses an id with a line break or NUL, and an event that is empty or has a line break', () => {
    ['a\nb', 'a\rb', `a${NUL}b`, 1].forEach((id) => {
      assert.throws(() => formatServerEvent({ id, data: '' }), { name: 'TypeError' }, JSON.stringify(id));
    });
    ['', 'a\nb', 'a\rb', 1].forEach((event) => {
      assert.throws(() => formatServerEvent({ event, data: '' }), { name: 'TypeError' }, JSON.stringify(event));
    });
  });

  test('refuses an event without data, which the browser would never dispatch', () => {
    assert.throws(() => formatServerEvent({ event: 'reset' }), { name: 'TypeError', message: /requires data beside an event/ });
    assert.throws(() => formatServerEvent({ id: 'a', event: 'reset' }), { name: 'TypeError' });
  });

  test('refuses a retry that is no whole number of milliseconds, data that is no text and a block without a field', () => {
    [-1, 1.5, '3000', Number.NaN].forEach((retry) => {
      assert.throws(() => formatServerEvent({ retry }), { name: 'TypeError' }, String(retry));
    });
    [{}, 1, null].forEach((data) => {
      assert.throws(() => formatServerEvent({ data }), { name: 'TypeError' }, String(data));
    });
    assert.throws(() => formatServerEvent(), { name: 'TypeError', message: /at least one field/ });
    assert.throws(() => formatServerEvent({}), { name: 'TypeError' });
  });
});

describe('SERVER_EVENT_COMMENT', () => {
  test('is a comment line and a blank line: the browser skips it and dispatches nothing', () => {
    assert.equal(SERVER_EVENT_COMMENT, ':\n\n');
  });
});
