import { parseServerEvents, readEventStream } from '#root/tests/helper/sse.js';
import { formatServerEvent, SERVER_EVENT_COMMENT } from '#utils/sse.js';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';

describe('parseServerEvents', () => {
  test('reads the blocks a text holds whole, and keeps the rest for later', () => {
    const text = `${formatServerEvent({ retry: 3000, id: 'a' })}${SERVER_EVENT_COMMENT}${formatServerEvent({ id: 'b', event: 'x', data: 'one\ntwo' })}data: half`;

    assert.deepEqual(parseServerEvents(text), {
      blocks: [
        { comments: [], retry: '3000', id: 'a' },
        { comments: [''] },
        {
          comments: [],
          id: 'b',
          event: 'x',
          data: 'one\ntwo',
        },
      ],
      rest: 'data: half',
    });
  });

  test('takes every line break a browser takes, and a field without a value', () => {
    assert.deepEqual(parseServerEvents('id\r\ndata:x\r\n\r\ndata\r\r').blocks, [
      { comments: [], id: '', data: 'x' },
      { comments: [], data: '' },
    ]);
  });
});

describe('readEventStream', () => {
  test('reads a Node stream as it comes, gives the events a browser dispatches and tells its end', async () => {
    const stream = new PassThrough();
    const reader = readEventStream(stream);

    stream.write(formatServerEvent({ retry: 1000 }));
    stream.write(formatServerEvent({ id: 'a', event: 'x', data: '1' }));

    const event = await reader.waitForEvent((block) => block.id === 'a', 'the event');

    assert.deepEqual(event, {
      comments: [],
      id: 'a',
      event: 'x',
      data: '1',
    });

    stream.end(SERVER_EVENT_COMMENT);
    await reader.waitForEnd();

    assert.equal(reader.events().length, 1);
    assert.equal(reader.blocks.length, 3);
    assert.ok(reader.text.endsWith(SERVER_EVENT_COMMENT));
  });

  test('reads the body of fetch()', async () => {
    const { body } = new Response(`${formatServerEvent({ event: 'y', data: '{}' })}`);
    const reader = readEventStream(body);

    await reader.ended;

    assert.deepEqual(reader.events().map((block) => block.event), ['y']);
    assert.equal(reader.isEnded, true);
  });
});
