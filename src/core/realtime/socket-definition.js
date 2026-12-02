import { addFiniteGuards } from '#core/schema/finite.js';
import { gateExpensiveKeywords } from '#core/schema/gate.js';
import { hasTypedData } from '#core/schema/route.js';
import { BODY_PART, REQUEST_PARTS } from '#core/schema/walk.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { SOCKET_FRAME_TYPE } from '#enums/socket.js';
import { findUnknownKey } from '#utils/object.js';
import { isFunction, isNonEmptyObject, isObject } from '#utils/type.js';

const SIGNATURE = 'defineSocket({ messages, events, onOpen, onClose })';

const DEFINITION_KEYS = Object.freeze(['messages', 'events', 'onOpen', 'onClose']);
const MESSAGE_KEYS = Object.freeze(['schema', 'handler']);
const HOOK_KEYS = Object.freeze(['onOpen', 'onClose']);

const MESSAGE_REFUSED_PARTS = Object.freeze(REQUEST_PARTS.filter((part) => part !== BODY_PART));

function isHook(value) {
  return value === undefined || value === null || isFunction(value);
}

function assertType(type, kind) {
  if (type === '' || type === SOCKET_FRAME_TYPE.ERROR) {
    throw new TypeError(`${SIGNATURE} names the ${kind} type "${type}": a type is not empty, and "${SOCKET_FRAME_TYPE.ERROR}" is the type of the frames that tell of a failure`);
  }
}

// The 200 is what a reply or a push of the type sends, its "data" cut as the response schema of a route cuts it.
function readFrameResponse(schema, label) {
  const response = isObject(schema)
    ? schema.response?.[HTTP_STATUS.OK]
    : undefined;

  if (!isObject(response) || response.content !== undefined || !hasTypedData(response)) {
    throw new TypeError(`${SIGNATURE}: ${label} requires a schema of createSchema() with .response(200, { data }), in the envelope form, without mediaType or content, and its "data" typed as a route requires it`);
  }

  return response;
}

function toFrameSchema(response) {
  return {
    type: 'object',
    properties: {
      type: { type: 'string' },
      id: { type: 'string' },
      ...response.properties,
    },
  };
}

// The compiler of a route skips the gate and the guards that the hook of the routes puts on a route schema.
function prepareBody(body, label) {
  if (body === undefined) {
    return null;
  }

  if (!isObject(body) || body.content !== undefined) {
    throw new TypeError(`${SIGNATURE}: ${label} requires its "body" as one JSON schema, not one by media type: a message is JSON`);
  }

  if (body.$async) {
    throw new TypeError(`${SIGNATURE}: ${label} has an asynchronous "body" ($async): its validator returns a promise, which passes everything; validate what needs I/O in the handler`);
  }

  return addFiniteGuards(gateExpensiveKeywords(body, { label: `${SIGNATURE}: the "body" of ${label}` }));
}

function prepareMessage(type, message) {
  const label = `the message "${type}"`;

  assertType(type, 'message');

  if (!isObject(message) || findUnknownKey(message, MESSAGE_KEYS) !== undefined || !isFunction(message.handler)) {
    throw new TypeError(`${SIGNATURE}: ${label} requires { schema, handler }: a schema of createSchema() and a function of (socket, data)`);
  }

  const response = readFrameResponse(message.schema, label);
  const part = MESSAGE_REFUSED_PARTS.find((name) => message.schema[name] !== undefined);

  if (part !== undefined) {
    throw new TypeError(`${SIGNATURE}: ${label} has a "${part}" schema: a message carries its "data" alone, checked by the "body"`);
  }

  return Object.freeze({
    body: prepareBody(message.schema.body, label),
    frameSchema: toFrameSchema(response),
    handler: message.handler,
  });
}

function prepareEvent(type, schema) {
  const label = `the event "${type}"`;

  assertType(type, 'event');

  const response = readFrameResponse(schema, label);
  const part = REQUEST_PARTS.find((name) => schema[name] !== undefined);

  if (part !== undefined) {
    throw new TypeError(`${SIGNATURE}: ${label} has a "${part}" schema: an event only goes out, cut by its 200`);
  }

  return Object.freeze({ frameSchema: toFrameSchema(response) });
}

function assertDefinition(definition) {
  if (!isObject(definition)) {
    throw new TypeError(`${SIGNATURE} requires an object`);
  }

  const unknown = findUnknownKey(definition, DEFINITION_KEYS);

  if (unknown !== undefined) {
    throw new TypeError(`${SIGNATURE} names "${unknown}", which it does not read: it takes ${DEFINITION_KEYS.join(', ')}`);
  }

  if (!isNonEmptyObject(definition.messages)) {
    throw new TypeError(`${SIGNATURE} requires "messages": a map of at least one type to { schema, handler }`);
  }

  if (definition.events !== undefined && !isObject(definition.events)) {
    throw new TypeError(`${SIGNATURE} requires "events", if given, to be a map of types to schemas of createSchema()`);
  }

  const hook = HOOK_KEYS.find((key) => !isHook(definition[key]));

  if (hook !== undefined) {
    throw new TypeError(`${SIGNATURE} requires "${hook}", if given, to be a function of (socket)`);
  }
}

// Checked and prepared when the module of the route loads. The types go into a Map: "__proto__" sent by a page is a type
// nobody declared, not a key of an object.
export function prepareSocketDefinition(definition) {
  assertDefinition(definition);

  return Object.freeze({
    messages: new Map(Object.entries(definition.messages).map(([type, message]) => [type, prepareMessage(type, message)])),
    events: new Map(Object.entries(definition.events ?? {}).map(([type, schema]) => [type, prepareEvent(type, schema)])),
    onOpen: definition.onOpen ?? null,
    onClose: definition.onClose ?? null,
  });
}
