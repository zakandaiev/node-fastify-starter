import { defineSocket } from '#core/realtime/socket.js';
import { createSchema } from '#core/schema/create-schema.js';
import { SOCKET_HANDLER } from '#core/schema/route.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_FRAME_TYPE } from '#enums/socket.js';
import { successEnvelope } from '#schemas/common/envelope.js';
import { json } from '#schemas/common/field.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const NOTE_SOURCE = Object.freeze({
  properties: {
    id: { type: 'integer' },
    title: { type: 'string', minLength: 1, maxLength: 20 },
    code: { type: 'string', pattern: '^[a-z]+$', maxLength: 10 },
    loose: { type: 'string', pattern: '^[a-z]+$' },
    extra: json('Free JSON'),
  },
});

const NOTE_SCHEMA = createSchema(NOTE_SOURCE)
  .body(['title', 'code'], { required: ['title'] })
  .response(HTTP_STATUS.OK, { data: ['id', 'title', 'extra'] })
  .build();
const EVENT_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { data: ['id', 'title'] }).build();
const NULL_DATA_SCHEMA = createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK).build();

const ITEM = Object.freeze({ type: 'object', properties: { id: { type: 'integer' } } });

const SIGNATURE = /^defineSocket\(\{ messages, events, onOpen, onClose \}\)/;
const UNTYPED_REPLY = /requires a schema of createSchema\(\) with \.response\(200, \{ data \}\), in the envelope form, without mediaType or content, and its "data" typed as a route requires it/;

function answerNote() {
  return { id: 1 };
}

function noteMessage(schema = NOTE_SCHEMA) {
  return { schema, handler: answerNote };
}

function defineNotes(overrides = {}) {
  return defineSocket({ messages: { 'note.add': noteMessage() }, ...overrides });
}

function withResponse(response) {
  return { response: { [HTTP_STATUS.OK]: response } };
}

function assertRefused(fn, message) {
  assert.throws(fn, (error) => {
    assert.equal(error.name, 'TypeError');
    assert.match(error.message, SIGNATURE);
    assert.match(error.message, message);

    return true;
  });
}

describe('defineSocket: what it builds', () => {
  test('gives the handler of a socket route, marked for the contract of the routes, from messages alone or with events and both hooks', () => {
    const handlers = [
      defineNotes(),
      defineNotes({
        events: { 'note.saved': EVENT_SCHEMA },
        onOpen: () => true,
        onClose: () => true,
      }),
      defineNotes({ events: {}, onOpen: null, onClose: undefined }),
    ];

    handlers.forEach((handler) => {
      assert.equal(typeof handler, 'function');
      assert.equal(handler[SOCKET_HANDLER], true);
    });
  });

  test('takes a message without a body, a 200 whose data is null, and a body field with a pattern under a maxLength', () => {
    const handler = defineSocket({
      messages: {
        ping: noteMessage(NULL_DATA_SCHEMA),
        'note.add': noteMessage(),
      },
    });

    assert.equal(handler[SOCKET_HANDLER], true);
  });
});

describe('defineSocket: refusals, each a TypeError at the load of the route', () => {
  test('refuses what is no object, an unknown key such as "feed", and missing or empty messages', () => {
    [undefined, null, [], 'notes'].forEach((definition) => assertRefused(() => defineSocket(definition), /requires an object/));
    assertRefused(() => defineNotes({ feed: {} }), /names "feed", which it does not read: it takes messages, events, onOpen, onClose/);
    [undefined, {}, [], null].forEach((messages) => {
      assertRefused(() => defineSocket({ messages }), /requires "messages": a map of at least one type to \{ schema, handler \}/);
    });
  });

  test('refuses events that are no map, and onOpen or onClose that are no function', () => {
    [[], 'note.saved', 1].forEach((events) => assertRefused(() => defineNotes({ events }), /requires "events", if given, to be a map/));
    ['onOpen', 'onClose'].forEach((hook) => {
      ['open', 1, {}, true].forEach((value) => {
        assertRefused(() => defineNotes({ [hook]: value }), new RegExp(`requires "${hook}", if given, to be a function of \\(socket\\)`));
      });
    });
  });

  test(`refuses the type "${SOCKET_FRAME_TYPE.ERROR}", which the frames of a failure carry, and an empty type, among the messages and among the events`, () => {
    [SOCKET_FRAME_TYPE.ERROR, ''].forEach((type) => {
      assertRefused(() => defineSocket({ messages: { [type]: noteMessage() } }), new RegExp(`names the message type "${type}"`));
      assertRefused(() => defineNotes({ events: { [type]: EVENT_SCHEMA } }), new RegExp(`names the event type "${type}"`));
    });
  });

  test('refuses a message that is not { schema, handler }: no object, a key of its own, a handler that is no function', () => {
    const entries = [null, 'note', { schema: NOTE_SCHEMA }, { schema: NOTE_SCHEMA, handler: 'answer' }, { ...noteMessage(), auth: true }];

    entries.forEach((entry) => {
      assertRefused(() => defineSocket({ messages: { 'note.add': entry } }), /the message "note\.add" requires \{ schema, handler \}/);
    });
  });

  test('refuses a message or an event whose 200 is missing, open, by mediaType or by content: what goes out is cut to its data', () => {
    const schemas = [
      undefined,
      createSchema(NOTE_SOURCE).response(HTTP_STATUS.CREATED, { data: ['id'] }).build(),
      createSchema(NOTE_SOURCE).response(HTTP_STATUS.OK, { mediaType: 'text/plain' }).build(),
      withResponse({ content: { 'application/json': { schema: successEnvelope(ITEM) } } }),
      withResponse(successEnvelope(json())),
      withResponse(successEnvelope({ type: 'object' })),
      withResponse({ $ref: 'envelope#' }),
    ];

    schemas.forEach((schema) => {
      assertRefused(() => defineSocket({ messages: { 'note.add': { schema, handler: answerNote } } }), UNTYPED_REPLY);
      assertRefused(() => defineNotes({ events: { 'note.saved': schema } }), UNTYPED_REPLY);
    });
  });

  test('refuses a message with a part of a request other than the body, and an event with any', () => {
    ['querystring', 'query', 'params', 'headers'].forEach((part) => {
      const schema = { ...NOTE_SCHEMA, [part]: ITEM };

      assertRefused(() => defineSocket({ messages: { 'note.add': noteMessage(schema) } }), new RegExp(`has a "${part}" schema: a message carries its "data" alone`));
    });
    ['body', 'querystring', 'params', 'headers'].forEach((part) => {
      assertRefused(() => defineNotes({ events: { 'note.saved': { ...EVENT_SCHEMA, [part]: ITEM } } }), new RegExp(`has a "${part}" schema: an event only goes out`));
    });
  });

  test('refuses a body that is asynchronous ($async), given by media type, or has a pattern without maxLength', () => {
    const asyncBody = { ...NOTE_SCHEMA, body: { ...NOTE_SCHEMA.body, $async: true } };
    const contentBody = { ...NOTE_SCHEMA, body: { content: { 'application/json': { schema: NOTE_SCHEMA.body } } } };
    const looseBody = createSchema(NOTE_SOURCE).body(['loose']).response(HTTP_STATUS.OK, { data: ['id'] }).build();

    assertRefused(() => defineSocket({ messages: { 'note.add': noteMessage(asyncBody) } }), /has an asynchronous "body" \(\$async\): its validator returns a promise, which passes everything/);
    assertRefused(() => defineSocket({ messages: { 'note.add': noteMessage(contentBody) } }), /requires its "body" as one JSON schema, not one by media type/);
    assertRefused(() => defineSocket({ messages: { 'note.add': noteMessage(looseBody) } }), /the "body" of the message "note\.add" .*has "pattern" without "maxLength"/);
  });
});
