import { encodeCursor, readCursorOrders } from '#core/db/cursor.js';
import { assertRouteContract } from '#core/schema/route.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { getNotificationChannelsSchema, getNotificationsSchema } from '#root/src/routes/v1/notifications/controller.js';
import useNotificationRoutes from '#root/src/routes/v1/notifications/index.js';
import { successBody } from '#root/tests/helper/app.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import {
  assertHeadsRefused,
  assertRefused,
  bothWays,
  buildOpenApp,
  injectAs,
  issueFor,
  listDeclaredRoutes,
  listHeadTwins,
  OUTAGE,
  readDocumentedOperations,
  readFailureLines,
  REFUSED_CONNECTION,
  UNAUTHENTICATED,
  UNAVAILABLE,
} from '#root/tests/helper/guard.js';
import { createLogSink } from '#root/tests/helper/log.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const OWN = Object.freeze({ auth: true });
const PUBLIC = Object.freeze({ auth: false });
const STREAMED = freezeDeep({ auth: true, rateLimit: createTestConfig().rateLimit.routes.stream });

const NOTIFICATIONS_URL = '/api/v1/notifications';
const CHANNELS_URL = `${NOTIFICATIONS_URL}/channels`;
const STREAM_URL = `${NOTIFICATIONS_URL}/stream`;
const READ_ALL_URL = `${NOTIFICATIONS_URL}/read`;
const READ_URL = `${NOTIFICATIONS_URL}/${uuidv7()}/read`;
const DOCUMENTED_READ_URL = `${NOTIFICATIONS_URL}/{id}/read`;
const LEAKS_URL = '/api/v1/leaks/notifications';
const CHANNEL_LEAKS_URL = '/api/v1/leaks/channels';
const MOVED_PREFIX = '/api/v2/notifications';

const BAD_ID = 'not-a-uuid';
const CAPITAL_ID = uuidv7().toUpperCase();

const NOT_FOUND = Object.freeze({ statusCode: 404, code: 'NOT_FOUND_ERROR', message: 'Not found' });
const INVALID = Object.freeze({ statusCode: 422, code: 'VALIDATION_ERROR', message: 'Validation error' });

const TAGS = Object.freeze(['Notifications']);
const UNAUTHORIZED_DESCRIPTION = 'Unauthorized: AUTHENTICATION_ERROR, SESSION_REVOKED';
const FIELDS = Object.freeze(['id', 'type', 'title', 'body', 'url', 'isRead', 'readAt', 'createdAt']);
const CHANNEL_FIELDS = Object.freeze(['channel', 'isMutable', 'isMuted', 'isReachable']);
const LIST_ORDER = freezeDeep({ enum: ['newest'], default: 'newest' });

const INBOX_ORDER = readCursorOrders(notificationSchema.sort, notificationSchema.properties, 'inbox').get('newest');
const PAGE_CURSOR = encodeCursor(INBOX_ORDER, { id: uuidv7(), createdAt: new Date() });

// Every route takes any signed-in user: past the guard, each goes to the database.
const REQUESTS = freezeDeep([
  ['GET /', { method: 'GET', url: NOTIFICATIONS_URL }],
  ['GET /channels', { method: 'GET', url: CHANNELS_URL }],
  ['PUT /read', { method: 'PUT', url: READ_ALL_URL }],
  ['PUT /:id/read', { method: 'PUT', url: READ_URL }],
]);

// The root of the prefix is served with the slash too: a guard that missed that spelling would leave it open.
const SLASH_REQUESTS = freezeDeep([['GET / with a slash', { method: 'GET', url: `${NOTIFICATIONS_URL}/` }]]);

const HEAD_REQUESTS = freezeDeep(listHeadTwins([...REQUESTS, ...SLASH_REQUESTS]));

// The stream has no HEAD twin: one would end the answer while the stream goes on.
const STREAM_REQUESTS = freezeDeep([['GET /stream', { method: 'GET', url: STREAM_URL }]]);

// What the validation of a route refuses, and its answer: a request the guard lets through ends there, short of the
// database.
const WRONG_REQUESTS = freezeDeep([
  ['GET / of a read flag that is no boolean', { url: `${NOTIFICATIONS_URL}?isRead=maybe` }, INVALID],
  ['GET / of an order it does not know', { url: `${NOTIFICATIONS_URL}?sort=oldest` }, INVALID],
  ['GET / of a page of no rows', { url: `${NOTIFICATIONS_URL}?limit=0` }, INVALID],
  ['GET / of a cursor longer than a page writes', { url: `${NOTIFICATIONS_URL}?cursor=${'a'.repeat(2049)}` }, INVALID],
  ['GET / of a cursor of astral characters, within maxLength as code points and past it as UTF-16 units', { url: `${NOTIFICATIONS_URL}?cursor=${encodeURIComponent('😀'.repeat(1100))}` }, INVALID],
  ['PUT /:id/read of no UUID', { method: 'PUT', url: `${NOTIFICATIONS_URL}/${BAD_ID}/read` }, NOT_FOUND],
  ['PUT /:id/read of a UUID in capitals', { method: 'PUT', url: `${NOTIFICATIONS_URL}/${CAPITAL_ID}/read` }, NOT_FOUND],
]);

// What a handler would hand out by mistake: the payload, the dedup key and the columns of the outbox.
const LEAKED_FIELDS = freezeDeep({
  userId: uuidv7(),
  channel: 'web',
  payload: { firstName: 'Anna', secret: 'payload-secret' },
  dedupKey: 'welcome:dedup-key:web',
  status: 'sent',
  attempts: 1,
  claimToken: uuidv7(),
  lastError: 'row-error',
});
const LEAKED_TEXTS = Object.freeze([LEAKED_FIELDS.payload.secret, LEAKED_FIELDS.dedupKey, LEAKED_FIELDS.claimToken, LEAKED_FIELDS.lastError]);

// What a handler of the channels would hand out by mistake: the user it reads, with the contacts and the chat of Telegram,
// and the record of a channel.
const LEAKED_CHANNEL_FIELDS = freezeDeep({
  id: uuidv7(),
  email: 'leaked-anna@example.com',
  phone: '+380671234567',
  telegramChatId: 2 ** 52 - 1,
  mutedField: 'isEmailMuted',
  recipient: 'leaked-recipient@example.com',
});
const LEAKED_CHANNEL_TEXTS = Object.freeze([
  LEAKED_CHANNEL_FIELDS.id,
  LEAKED_CHANNEL_FIELDS.email,
  LEAKED_CHANNEL_FIELDS.phone,
  String(LEAKED_CHANNEL_FIELDS.telegramChatId),
  LEAKED_CHANNEL_FIELDS.mutedField,
  LEAKED_CHANNEL_FIELDS.recipient,
]);

function readJsonSchema(part) {
  return part?.content?.[MEDIA_TYPE.JSON]?.schema;
}

function readParameters(parameters = []) {
  return parameters.map((parameter) => [parameter.in, parameter.name, parameter.required]);
}

describe('routes of notifications: who may call them', () => {
  test('each has the method, the path and the security of its contract, and the GET a HEAD twin of its security: every route takes any signed-in user, and no scope', async (t) => {
    const routes = await listDeclaredRoutes(await buildDownApp(t), useNotificationRoutes, MOVED_PREFIX);

    assert.deepEqual(routes.filter(({ method }) => method !== 'HEAD').map(({ method, url, security }) => [method, url, security]), [
      ['GET', MOVED_PREFIX, OWN],
      ['GET', `${MOVED_PREFIX}/channels`, OWN],
      ['GET', `${MOVED_PREFIX}/stream`, STREAMED],
      ['PUT', `${MOVED_PREFIX}/read`, OWN],
      ['PUT', `${MOVED_PREFIX}/:id/read`, OWN],
    ]);
    assert.deepEqual(routes.filter(({ method }) => method === 'HEAD').map(({ url, security }) => [url, security]), [
      [MOVED_PREFIX, OWN],
      [`${MOVED_PREFIX}/`, OWN],
      [`${MOVED_PREFIX}/channels`, OWN],
    ]);
    routes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('a guest gets 401 that names the Bearer scheme from every one, before a wrong query or a wrong id is looked at', async (t) => {
    const fastify = await buildDownApp(t);
    const requests = [...REQUESTS, ...SLASH_REQUESTS, ...STREAM_REQUESTS, ...WRONG_REQUESTS];
    const responses = await Promise.all(requests.map(([, request]) => fastify.inject(request)));
    const heads = await Promise.all(HEAD_REQUESTS.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, UNAUTHENTICATED, requests.map(([name]) => name));
    assertHeadsRefused(heads, UNAUTHENTICATED, HEAD_REQUESTS.map(([name]) => name));
  });

  test('the stream has no HEAD twin: a HEAD of it finds no route', async (t) => {
    const fastify = await buildDownApp(t);
    const [response] = await injectAs(fastify, issueFor(fastify), [['HEAD /stream', { method: 'HEAD', url: STREAM_URL }]]);

    assert.equal(response.statusCode, 404);
  });
});

describe('routes of notifications with a service down', () => {
  test('with Redis and the database down, every route answers a valid token 503 with Retry-After, the stream too', async (t) => {
    const fastify = await buildDownApp(t);
    const requests = [...REQUESTS, ...STREAM_REQUESTS];
    const responses = await injectAs(fastify, issueFor(fastify), requests);

    assertRefused(responses, UNAVAILABLE, requests.map(([name]) => name));
  });

  test('with Redis alive and the database down, a token of no scope passes the guard of every route, the list with a read flag and a page too: each reaches the database and answers the 500 of its outage', async (t) => {
    const sink = createLogSink();
    const fastify = await buildOpenApp(t, { logger: { level: 'error', stream: sink.stream } });
    const requests = [
      ...REQUESTS,
      ...STREAM_REQUESTS,
      ['GET / of the unread ones, a page deep', { method: 'GET', url: `${NOTIFICATIONS_URL}?isRead=false&sort=newest&limit=5&cursor=${PAGE_CURSOR}` }],
      ['GET / of the read ones', { method: 'GET', url: `${NOTIFICATIONS_URL}?isRead=true` }],
    ];
    const responses = await injectAs(fastify, issueFor(fastify), requests);

    assertRefused(responses, OUTAGE, requests.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), requests.map(() => [REFUSED_CONNECTION]));
  });

  test('a read flag that is no boolean, an order it does not know and a page out of its bounds are 422, and an id that is not a UUID in lower case 404, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t);
    const responses = await injectAs(fastify, issueFor(fastify), WRONG_REQUESTS);

    assert.deepEqual(
      responses.map((response, index) => [WRONG_REQUESTS[index][0], response.statusCode, response.json().code]),
      WRONG_REQUESTS.map(([name, , refusal]) => [name, refusal.statusCode, refusal.code]),
    );
    assert.deepEqual(responses[0].json().validation, [{
      column: 'isRead',
      columnValue: 'maybe',
      operator: 'type',
      operatorValue: 'boolean',
    }]);
  });
});

describe('routes of notifications: what they say', () => {
  test('in dev mode the spec documents each under the tag Notifications, for the cookie and the Bearer header with no role, with 401 and no 409', async (t) => {
    const operations = await readDocumentedOperations(t, NOTIFICATIONS_URL);

    assert.deepEqual(operations.map(([name, operation]) => [name, operation.security]), [
      [`GET ${NOTIFICATIONS_URL}`, bothWays([])],
      [`GET ${CHANNELS_URL}`, bothWays([])],
      [`GET ${STREAM_URL}`, bothWays([])],
      [`PUT ${READ_ALL_URL}`, bothWays([])],
      [`PUT ${DOCUMENTED_READ_URL}`, bothWays([])],
    ]);
    assert.deepEqual(
      operations.map(([name, { tags, responses }]) => [name, tags, responses['401']?.description, Object.hasOwn(responses, '409')]),
      operations.map(([name]) => [name, TAGS, UNAUTHORIZED_DESCRIPTION, false]),
    );
  });

  test('in dev mode the spec documents the query of the list, its read flag, its one order and its page, the id in the path of the mark of one, a row of the list as every field of a notification, a channel by its name and three flags, and no body for a mark', async (t) => {
    const operations = await readDocumentedOperations(t, NOTIFICATIONS_URL);
    const list = operations.find(([name]) => name === `GET ${NOTIFICATIONS_URL}`)[1];
    const channels = operations.find(([name]) => name === `GET ${CHANNELS_URL}`)[1];
    const rows = { type: 'array', items: { type: 'object', properties: notificationSchema.properties } };
    const channelItems = readJsonSchema(channels.responses['200']).properties.data.items;

    assert.deepEqual(operations.map(([name, { parameters }]) => [name, readParameters(parameters)]), [
      [`GET ${NOTIFICATIONS_URL}`, [
        ['query', 'isRead', false],
        ['query', 'sort', false],
        ['query', 'limit', false],
        ['query', 'cursor', false],
      ]],
      [`GET ${CHANNELS_URL}`, []],
      [`GET ${STREAM_URL}`, [['header', 'last-event-id', false]]],
      [`PUT ${READ_ALL_URL}`, []],
      [`PUT ${DOCUMENTED_READ_URL}`, [['path', 'id', true]]],
    ]);
    assert.deepEqual(pick(list.parameters.find(({ name }) => name === 'isRead').schema, ['type']), { type: 'boolean' });
    assert.deepEqual(pick(list.parameters.find(({ name }) => name === 'sort').schema, ['enum', 'default']), LIST_ORDER);
    assert.deepEqual(operations.map(([name, { responses }]) => [name, Object.keys(responses).filter((code) => code.startsWith('2'))]), [
      [`GET ${NOTIFICATIONS_URL}`, ['200']],
      [`GET ${CHANNELS_URL}`, ['200']],
      [`GET ${STREAM_URL}`, ['200']],
      [`PUT ${READ_ALL_URL}`, ['204']],
      [`PUT ${DOCUMENTED_READ_URL}`, ['204']],
    ]);
    assert.deepEqual(readJsonSchema(list.responses['200']).properties.data, rows);
    assert.deepEqual(Object.keys(readJsonSchema(list.responses['200']).properties.pagination.properties), ['total', 'limit', 'nextCursor', 'canLoadMore']);
    assert.deepEqual(pick(list.parameters.find(({ name }) => name === 'cursor').schema, ['type', 'maxLength']), { type: 'string', maxLength: 2048 });
    assert.deepEqual(Object.keys(operations.find(([name]) => name === `GET ${STREAM_URL}`)[1].responses['200'].content), [MEDIA_TYPE.EVENT_STREAM]);
    assert.deepEqual(Object.keys(notificationSchema.properties), FIELDS);
    assert.deepEqual(Object.keys(channelItems.properties), CHANNEL_FIELDS);
    assert.deepEqual(channelItems.properties.channel.enum, Object.values(NOTIFICATION_CHANNEL));
    assert.deepEqual(CHANNEL_FIELDS.slice(1).map((field) => channelItems.properties[field].type), ['boolean', 'boolean', 'boolean']);
  });

  test('what a handler would hand out by mistake never reaches the body: a row of the list is the fields of a notification, without its payload, its dedup key or a column of the outbox', async (t) => {
    const fastify = await buildDownApp(t);
    const row = { ...notificationSchema.example, type: NOTIFICATION_TYPE.USER_WELCOME };

    fastify.get(LEAKS_URL, { schema: getNotificationsSchema, security: PUBLIC }, (request, reply) => reply.list({ data: [{ ...row, ...LEAKED_FIELDS }] }));

    const response = await fastify.inject(LEAKS_URL);

    assert.deepEqual(response.json(), successBody(response, [pick(row, FIELDS)]));
    assert.deepEqual(LEAKED_TEXTS.filter((text) => response.body.includes(text)), []);
  });

  test('what a handler of the channels would hand out by mistake never reaches the body: a channel is its name and its three flags, without the user, a contact or the chat of Telegram', async (t) => {
    const fastify = await buildDownApp(t);
    const setting = {
      channel: NOTIFICATION_CHANNEL.EMAIL,
      isMutable: true,
      isMuted: false,
      isReachable: true,
    };

    fastify.get(CHANNEL_LEAKS_URL, { schema: getNotificationChannelsSchema, security: PUBLIC }, (request, reply) => reply.list({ data: [{ ...setting, ...LEAKED_CHANNEL_FIELDS }] }));

    const response = await fastify.inject(CHANNEL_LEAKS_URL);

    assert.deepEqual(response.json(), successBody(response, [setting]));
    assert.deepEqual(LEAKED_CHANNEL_TEXTS.filter((text) => response.body.includes(text)), []);
  });
});
