import { IMAGE_INPUT_TYPES } from '#core/image/profile.js';
import { assertRouteContract } from '#core/schema/route.js';
import { FILE_CHECK } from '#enums/file-check.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import {
  getEmailCodeSchema,
  getUserSchema,
  getUsersSchema,
  postEmailCodeSchema,
  putEmailSchema,
} from '#root/src/routes/v1/users/controller.js';
import useUserRoutes from '#root/src/routes/v1/users/index.js';
import { describeAnswer, errorBody, successBody } from '#root/tests/helper/app.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import {
  assertHeadsRefused,
  assertRefused,
  bothWays,
  buildOpenApp,
  DEV_ENV,
  describeRefusal,
  expectStatuses,
  FORBIDDEN,
  injectAs,
  issueFor,
  listBadBodies,
  listDeclaredRoutes,
  listHeadTwins,
  listOperations,
  listWrongRequests,
  OUTAGE,
  probeGuard,
  readDocumentedOperations,
  readFailureLines,
  readSpec,
  REFUSED_CONNECTION,
  UNAUTHENTICATED,
  UNAVAILABLE,
  withHeaders,
} from '#root/tests/helper/guard.js';
import { createLogSink } from '#root/tests/helper/log.js';
import {
  createImage,
  createUploadSection,
  listStored,
  removeTestUploads,
  textPart,
} from '#root/tests/helper/multipart.js';
import { avatarPart, patchMeFormRequest } from '#root/tests/helper/route.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import * as userSchema from '#schemas/entity/user.js';
import { mapSeries } from '#utils/async.js';
import { convertMsToWholeSeconds, convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, omit, pick } from '#utils/object.js';
import { convertStringToBytes } from '#utils/string.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, describe, test } from 'node:test';

after(() => removeTestUploads());

const PUBLIC = Object.freeze({ auth: false });
const OWN = Object.freeze({ auth: true });
const READ = freezeDeep({ auth: true, scopes: ['users:read', 'users:manage'] });
const MANAGE = freezeDeep({ auth: true, scopes: ['users:manage'] });

const USERS_URL = '/api/v1/users';
const ME_URL = `${USERS_URL}/me`;
const USER_URL = `${USERS_URL}/${uuidv7()}`;
const BAD_ID = 'not-a-uuid';
const CAPITAL_ID = uuidv7().toUpperCase();
const BAD_USER_URL = `${USERS_URL}/${BAD_ID}`;
const DOCUMENTED_USER_URL = `${USERS_URL}/{id}`;
const LEAKS_URL = '/api/v1/leaks/users';

const MOVED_PREFIX = '/api/v2/users';

const NAME = 'Anna';
const JOINED_NAME = 'Jean-Luc';
const APOSTROPHE_NAME = "O'Connor";
const CYRILLIC_NAME = "Мар'яна";
const PADDED_NAME = '  Kovalenko  ';
const PADDED_EMAIL = '  Anna@Example.COM  ';
const TITLED_NAME = 'Dr. X';
const DIGIT_NAME = 'R2D2';
const GRINNING_FACE = String.fromCodePoint(0x1F600);
const EMOJI_NAME = `${NAME}${GRINNING_FACE}`;
const NOT_AN_ADDRESS = 'anna.example.com';
const NOT_TEXT = 42;
const UNKNOWN_SORT = 'oldest';
const BODY_FIELD = 'firstName';

const NOT_FOUND = Object.freeze({ statusCode: 404, code: 'NOT_FOUND_ERROR', message: 'Not found' });
const UNCHANGED = Object.freeze({ statusCode: 409, code: 'NO_CHANGES', message: 'No changes' });
const INVALID = Object.freeze({ statusCode: 422, code: 'VALIDATION_ERROR', message: 'Validation error' });

const UNCHANGED_EXAMPLE = Object.freeze({ status: 'error', code: UNCHANGED.code, message: UNCHANGED.message });
const PROTECTED_EXAMPLE = Object.freeze({ status: 'error', code: 'GROUP_PROTECTED', message: 'Group is protected' });
const USERS_TAGS = Object.freeze(['Users']);
const UNAUTHORIZED_DESCRIPTION = 'Unauthorized: AUTHENTICATION_ERROR, SESSION_REVOKED';
const FORBIDDEN_DESCRIPTION = 'Forbidden: AUTHORIZATION_ERROR, ORIGIN_ERROR';

const NO_SCOPES = Object.freeze([]);
const READER = Object.freeze(['users:read']);
const MANAGER = Object.freeze(['users:manage']);
const ALL_SCOPES_OF_USERS = Object.freeze(['users:*']);
const ALL_SCOPES_OF_GROUPS = Object.freeze(['groups:*']);
const READER_WITH_GROUPS = Object.freeze(['groups:*', 'users:read']);
const FULL_ACCESS = Object.freeze(['*']);

const LIST_FIELDS = Object.freeze(['id', 'email', 'firstName', 'lastName', 'avatarUrl', 'status', 'createdAt']);
const MANAGED_FIELDS = Object.freeze(['email', 'firstName', 'lastName']);
const PROFILE_FIELDS = Object.freeze(['firstName', 'lastName', 'locale', 'timezone']);
const NAME_FORMAT = 'person-name';
const EMAIL_FORMAT = 'email';
const TIME_ZONE_FORMAT = 'time-zone';
const LOCALES = Object.freeze(['en', 'uk', null]);
const UNKNOWN_LOCALE = 'de';
const UNKNOWN_ZONE = 'Mars/Base';
const OLD_ZONE_NAME = 'Europe/Kiev';
const TIME_ZONE_COLUMN_LENGTH = 64;
const LONG_ZONE = 'a'.repeat(TIME_ZONE_COLUMN_LENGTH + 1);
const NULLABLE_TEXT = Object.freeze(['string', 'null']);
const SUCCESS_CODES = Object.freeze(['200', '204']);
const LIST_ORDER = freezeDeep({ enum: ['newest', 'name'], default: 'newest' });

// The avatar of PATCH /me: in JSON null alone, which removes it, in a form a file of these types and size.
const AVATAR_JSON_FIELD = freezeDeep({ type: 'null', description: 'null removes the file; a file itself is sent as multipart/form-data' });
const AVATAR_FORM_FIELD = freezeDeep({
  type: 'string',
  format: 'binary',
  description: 'A file of image/jpeg, image/png, image/webp, of at most 5 MB; the text null removes it',
});
const AVATAR_MAX_SIZE = convertStringToBytes('5MB');
const SMALL_AVATAR_MAX_SIZE = '1MB';
const KB = 1024;

// The key of a file of somebody else, as a client would name it in place of the file.
const STRANGER_KEY = `${uuidv7()}.webp`;

const PHOTO_WIDTH = 64;
const PHOTO_HEIGHT = 48;
const PHOTO = await createImage(PHOTO_WIDTH, PHOTO_HEIGHT).png().toBuffer();
const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(KB)]);
const OVERSIZED = Buffer.alloc(AVATAR_MAX_SIZE + KB, 1);

// A request each route takes from a caller with the scopes beside it: past the guard, it goes to the database.
const REQUESTS = freezeDeep([
  ['GET /me', { method: 'GET', url: ME_URL }, NO_SCOPES],
  ['PATCH /me', { method: 'PATCH', url: ME_URL, payload: { firstName: NAME } }, NO_SCOPES],
  ['DELETE /me', { method: 'DELETE', url: ME_URL }, NO_SCOPES],
  ['GET /', { method: 'GET', url: USERS_URL }, READER],
  ['GET /:id', { method: 'GET', url: USER_URL }, READER],
  ['PATCH /:id', { method: 'PATCH', url: USER_URL, payload: { firstName: NAME } }, MANAGER],
  ['DELETE /:id', { method: 'DELETE', url: USER_URL }, MANAGER],
  ['POST /:id/block', { method: 'POST', url: `${USER_URL}/block` }, MANAGER],
  ['POST /:id/unblock', { method: 'POST', url: `${USER_URL}/unblock` }, MANAGER],
]);

const SCOPED_REQUESTS = freezeDeep(REQUESTS.filter(([, request]) => request.url !== ME_URL));

// The root of the prefix is served with the slash too: a guard that missed that spelling would leave it open.
const SLASH_REQUESTS = freezeDeep([['GET / with a slash', { method: 'GET', url: `${USERS_URL}/` }]]);

const HEAD_REQUESTS = freezeDeep(listHeadTwins([...REQUESTS, ...SLASH_REQUESTS]));

const SCOPED_HEAD_REQUESTS = freezeDeep(HEAD_REQUESTS.filter(([, request]) => request.url !== ME_URL));

// The settings of SMTP turn the email channel on, and with it the routes that confirm an email by a code.
const SMTP_ENV = Object.freeze({ APP_SMTP_HOST: 'smtp.example.com', APP_SMTP_PORT: '587', APP_SMTP_FROM: 'noreply@app.test' });

const EMAIL_URL = `${ME_URL}/email`;
const EMAIL_CODE_URL = `${EMAIL_URL}/code`;
const MOVED_EMAIL_URL = `${MOVED_PREFIX}/me/email`;
const NEW_EMAIL = 'anna.new@example.com';
const CODE = '048213';
const CODE_LENGTH = 6;
const CODE_PATTERN = '^[0-9]{6}$';
const LETTER_CODE = '04821a';
const SPACED_CODE = ' 48213';
const ARABIC_INDIC_ZERO = 0x0660;
const FOREIGN_DIGITS_CODE = Array.from(CODE, (digit) => String.fromCodePoint(ARABIC_INDIC_ZERO + Number(digit))).join('');
const DELIVERY_STATES = Object.freeze(['pending', 'sent', 'undeliverable']);
const CLIENT_IP = '203.0.113.10';
const OTHER_CLIENT_IP = '203.0.113.20';

const EMAIL_REQUESTS = freezeDeep([
  ['GET /me/email/code', { method: 'GET', url: EMAIL_CODE_URL }],
  ['POST /me/email/code', { method: 'POST', url: EMAIL_CODE_URL, payload: { email: NEW_EMAIL } }],
  ['PUT /me/email', { method: 'PUT', url: EMAIL_URL, payload: { email: NEW_EMAIL, code: CODE } }],
]);
const EMAIL_BODY_REQUESTS = freezeDeep(EMAIL_REQUESTS.filter(([, request]) => request.payload !== undefined));
const EMAIL_HEAD_REQUESTS = freezeDeep(listHeadTwins(EMAIL_REQUESTS));

// Bodies the validation of each route refuses: a guest is refused before it looks at them.
const EMAIL_WRONG_BODIES = freezeDeep([
  ['POST /me/email/code of no address', { method: 'POST', url: EMAIL_CODE_URL, payload: { email: NOT_AN_ADDRESS } }],
  ['PUT /me/email of a code with a letter', { method: 'PUT', url: EMAIL_URL, payload: { email: NEW_EMAIL, code: LETTER_CODE } }],
]);

const RATE_LIMITED = Object.freeze({ code: 'RATE_LIMIT_ERROR', message: 'Rate limit exceeded' });
const CONFLICT_DESCRIPTIONS = Object.freeze({
  [`GET ${EMAIL_CODE_URL}`]: 'Conflict: CODE_EXPIRED',
  [`POST ${EMAIL_CODE_URL}`]: 'Conflict: NO_CHANGES',
  [`PUT ${EMAIL_URL}`]: 'Conflict: CODE_INVALID, CODE_EXPIRED, CONTACT_TAKEN',
});
const TOO_MANY_DESCRIPTION = 'Too Many Requests: RATE_LIMIT_ERROR';
const CONTACT_CHECK_REFUSAL = /^config\.rateLimit\.routes\.contactCheck requires max to be a whole number not below config\.verification\.maxAttempts/;

// The email of a body that confirms an address, as that of a user but never null.
const ADDRESS_FIELD = freezeDeep({ ...userSchema.properties.email, type: 'string' });

// What the validation of a route refuses, and its answer: a request the guard lets through ends there, short of the
// database.
const GUARD_PROBES = freezeDeep({
  'PATCH /me': [{ method: 'PATCH', url: ME_URL, payload: { firstName: TITLED_NAME } }, 422],
  'GET /': [{ url: `${USERS_URL}?sort=${UNKNOWN_SORT}` }, 422],
  'HEAD /': [{ method: 'HEAD', url: `${USERS_URL}?sort=${UNKNOWN_SORT}` }, 422],
  'GET /:id': [{ url: BAD_USER_URL }, 404],
  'HEAD /:id': [{ method: 'HEAD', url: BAD_USER_URL }, 404],
  'PATCH /:id': [{ method: 'PATCH', url: USER_URL, payload: { firstName: NOT_TEXT } }, 422],
  'DELETE /:id': [{ method: 'DELETE', url: BAD_USER_URL }, 404],
  'POST /:id/block': [{ method: 'POST', url: `${BAD_USER_URL}/block` }, 404],
  'POST /:id/unblock': [{ method: 'POST', url: `${BAD_USER_URL}/unblock` }, 404],
});

const OWNING = Object.freeze(['PATCH /me']);
const READING = Object.freeze(['GET /', 'HEAD /', 'GET /:id', 'HEAD /:id']);
const CHANGING = Object.freeze(['PATCH /:id', 'DELETE /:id', 'POST /:id/block', 'POST /:id/unblock']);
const DELETE_ME = 'DELETE /me';

// DELETE /me clears the cookies of its session once the user is gone, unless it came with a Bearer token: only one with
// the cookie shows that a deletion which failed leaves them.
function withToken(fastify, [name, request, scopes]) {
  const { cookies, headers } = issueFor(fastify, scopes);

  return name === DELETE_ME
    ? { ...request, cookies }
    : withHeaders(request, headers);
}

function injectPatches(fastify, entries) {
  return Promise.all(entries.map(([, url, payload, { headers }]) => fastify.inject({
    method: 'PATCH',
    url,
    payload,
    headers,
  })));
}

function describeInvalid(response, entry) {
  const refusal = describeRefusal(response, INVALID);

  return { ...refusal, body: { ...refusal.body, validation: [entry] } };
}

function listUserRequests(id) {
  const url = `${USERS_URL}/${id}`;

  return [
    ['GET /:id', { method: 'GET', url }],
    ['PATCH /:id', { method: 'PATCH', url, payload: { firstName: NAME } }],
    ['DELETE /:id', { method: 'DELETE', url }],
    ['POST /:id/block', { method: 'POST', url: `${url}/block` }],
    ['POST /:id/unblock', { method: 'POST', url: `${url}/unblock` }],
  ];
}

function listSelfChanges({ userId, scopes, headers }) {
  return listUserRequests(userId)
    .filter(([name]) => CHANGING.includes(name))
    .map(([name, request]) => [`${name} of themselves with ${scopes.join(', ')}`, withHeaders(request, headers)]);
}

function readJsonSchema(part) {
  return part?.content?.[MEDIA_TYPE.JSON]?.schema;
}

function readSuccess(responses) {
  const code = SUCCESS_CODES.find((statusCode) => Object.hasOwn(responses, statusCode));

  return [code, readJsonSchema(responses[code])?.properties.data];
}

function readFormats(schema) {
  return Object.entries(schema.properties).map(([field, { format }]) => [field, format]);
}

function readParameters(parameters = []) {
  return parameters.map((parameter) => [parameter.in, parameter.name, parameter.required]);
}

function patchMeForm(headers, parts) {
  return withHeaders(patchMeFormRequest(parts), headers);
}

// An app whose storage root is a folder of its own: what a test stores there is all its root holds.
async function buildUploadApp(build, t, sections = {}) {
  const fastify = await build(t, { ...sections, upload: { ...sections.upload, ...createUploadSection() } });

  return { fastify, root: fastify.config.upload.storage.root };
}

function repeat(count, value) {
  return Array.from({ length: count }, () => value);
}

// A request from the loopback that names no client is one of the own network, which no limit counts.
function from(ip) {
  return { [HEADER.X_FORWARDED_FOR]: ip };
}

function isEmailRoute({ url }) {
  return url.startsWith(MOVED_EMAIL_URL);
}

function describeRoutes(routes) {
  return routes.map(({ method, url, security }) => [method, url, security]);
}

function createEntry(column, columnValue, operator, operatorValue) {
  return {
    column,
    columnValue,
    operator,
    operatorValue,
  };
}

async function readEmailOperations(t) {
  const response = await readSpec(await buildDownApp(t, { env: { ...DEV_ENV, ...SMTP_ENV } }));

  assert.equal(response.statusCode, 200);

  return listOperations(response.json().paths, EMAIL_URL);
}

function describeLimited(response, window) {
  const retryAfter = Number(response.headers[HEADER.RETRY_AFTER]);
  const windowSeconds = convertMsToWholeSeconds(convertStringToMs(window));

  return {
    statusCode: response.statusCode,
    body: response.json(),
    isRetryAfterInWindow: Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= windowSeconds,
  };
}

function expectLimited(response) {
  return {
    statusCode: 429,
    body: errorBody(response, RATE_LIMITED.code, RATE_LIMITED.message),
    isRetryAfterInWindow: true,
  };
}

describe('routes of users: who may call them', () => {
  test('each has the method, the path and the security of its contract, and a GET a HEAD twin of its security: one\'s own account takes any signed-in user, a read users:read or users:manage, a change users:manage', async (t) => {
    const routes = await listDeclaredRoutes(await buildDownApp(t), useUserRoutes, MOVED_PREFIX);

    assert.deepEqual(routes.filter(({ method }) => method !== 'HEAD').map(({ method, url, security }) => [method, url, security]), [
      ['GET', `${MOVED_PREFIX}/me`, OWN],
      ['PATCH', `${MOVED_PREFIX}/me`, OWN],
      ['DELETE', `${MOVED_PREFIX}/me`, OWN],
      ['GET', MOVED_PREFIX, READ],
      ['GET', `${MOVED_PREFIX}/:id`, READ],
      ['PATCH', `${MOVED_PREFIX}/:id`, MANAGE],
      ['DELETE', `${MOVED_PREFIX}/:id`, MANAGE],
      ['POST', `${MOVED_PREFIX}/:id/block`, MANAGE],
      ['POST', `${MOVED_PREFIX}/:id/unblock`, MANAGE],
    ]);
    assert.deepEqual(routes.filter(({ method }) => method === 'HEAD').map(({ url, security }) => [url, security]), [
      [`${MOVED_PREFIX}/me`, OWN],
      [MOVED_PREFIX, READ],
      [`${MOVED_PREFIX}/`, READ],
      [`${MOVED_PREFIX}/:id`, READ],
    ]);
    routes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('a guest gets 401 that names the Bearer scheme from every one, before a body over bodyLimit, invalid JSON, a wrong id or a wrong query is looked at', async (t) => {
    const fastify = await buildDownApp(t);
    const requests = [...REQUESTS, ...SLASH_REQUESTS, ...listBadBodies(fastify, REQUESTS, BODY_FIELD), ...listWrongRequests(GUARD_PROBES)];
    const responses = await Promise.all(requests.map(([, request]) => fastify.inject(request)));
    const heads = await Promise.all(HEAD_REQUESTS.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, UNAUTHENTICATED, requests.map(([name]) => name));
    assertHeadsRefused(heads, UNAUTHENTICATED, HEAD_REQUESTS.map(([name]) => name));
  });

  test('a guest who sends PATCH /me a form with a photo gets 401 before the body is parsed: the storage root is never even made', async (t) => {
    const { fastify, root } = await buildUploadApp(buildDownApp, t);
    const response = await fastify.inject(patchMeForm({}, [textPart('firstName', NAME), avatarPart(PHOTO)]));

    assertRefused([response], UNAUTHENTICATED);
    assert.equal(existsSync(root), false);
  });

  test('a user whose token lacks the scopes of a route gets 403 that names no scheme and may not be stored, before a body over bodyLimit, invalid JSON, a wrong id or a wrong query is looked at', async (t) => {
    const fastify = await buildOpenApp(t);
    const changes = SCOPED_REQUESTS.filter(([name]) => CHANGING.includes(name));
    const requests = [
      ...SCOPED_REQUESTS,
      ...SLASH_REQUESTS,
      ...listBadBodies(fastify, SCOPED_REQUESTS, BODY_FIELD),
      ...listWrongRequests(GUARD_PROBES, [...READING, ...CHANGING]),
    ];
    const ofReader = [...changes, ...listBadBodies(fastify, changes, BODY_FIELD), ...listWrongRequests(GUARD_PROBES, CHANGING)];
    const [ofNobody, ofGroupsOnly, ofUserReader] = await Promise.all([
      injectAs(fastify, issueFor(fastify, NO_SCOPES), requests),
      injectAs(fastify, issueFor(fastify, ALL_SCOPES_OF_GROUPS), requests),
      injectAs(fastify, issueFor(fastify, READER_WITH_GROUPS), ofReader),
    ]);
    const heads = await injectAs(fastify, issueFor(fastify, ALL_SCOPES_OF_GROUPS), SCOPED_HEAD_REQUESTS);

    assertRefused(ofNobody, FORBIDDEN, requests.map(([name]) => name));
    assertRefused(ofGroupsOnly, FORBIDDEN, requests.map(([name]) => name));
    assertRefused(ofUserReader, FORBIDDEN, ofReader.map(([name]) => name));
    assertHeadsRefused(heads, FORBIDDEN, SCOPED_HEAD_REQUESTS.map(([name]) => name));
  });

  test('reading takes users:read or users:manage and a change users:manage, either also through users:* or full access, the scopes of groups pass neither, and one\'s own profile takes no scope at all', async (t) => {
    const fastify = await buildOpenApp(t);
    const names = [...OWNING, ...READING, ...CHANGING];
    const profiles = [
      [NO_SCOPES, OWNING],
      [ALL_SCOPES_OF_GROUPS, OWNING],
      [READER, [...OWNING, ...READING]],
      [READER_WITH_GROUPS, [...OWNING, ...READING]],
      [MANAGER, names],
      [ALL_SCOPES_OF_USERS, names],
      [FULL_ACCESS, names],
    ];
    const statuses = await Promise.all(profiles.map(([scopes]) => probeGuard(fastify, GUARD_PROBES, scopes, names)));

    assert.deepEqual(
      statuses.map((list, index) => [profiles[index][0], list]),
      profiles.map(([scopes, passing]) => [scopes, expectStatuses(GUARD_PROBES, names, passing)]),
    );
  });

  test('a user whose token holds no scope passes the guard of PATCH /me and DELETE /me: the parser of the body comes next and answers a body over bodyLimit with 413 and invalid JSON with 400, not 403', async (t) => {
    const fastify = await buildOpenApp(t);
    const entries = listBadBodies(fastify, REQUESTS.filter(([, request]) => request.url === ME_URL && request.method !== 'GET'), BODY_FIELD);
    const responses = await injectAs(fastify, issueFor(fastify, NO_SCOPES), entries);

    assert.deepEqual(
      responses.map((response, index) => [entries[index][0], describeAnswer(response)]),
      responses.map((response, index) => [entries[index][0], describeRefusal(response, entries[index][2])]),
    );
  });
});

describe('routes of users with a service down', () => {
  test('with Redis and the database down, every route answers a valid token 503 with Retry-After, with the scopes or with none: the session is checked before the scopes', async (t) => {
    const fastify = await buildDownApp(t);
    const [ofHolder, ofNobody] = await Promise.all([
      injectAs(fastify, issueFor(fastify, FULL_ACCESS), REQUESTS),
      injectAs(fastify, issueFor(fastify, NO_SCOPES), REQUESTS),
    ]);

    assertRefused([...ofHolder, ...ofNobody], UNAVAILABLE, [...REQUESTS, ...REQUESTS].map(([name]) => name));
  });

  test('with Redis alive and the database down, the scopes of its contract take a token past the guard of every route, and one with no scope past those of one\'s own account: each reaches the database and answers the 500 of its outage, and DELETE /me with the cookie of its session clears no cookie', async (t) => {
    const sink = createLogSink();
    const fastify = await buildOpenApp(t, { logger: { level: 'error', stream: sink.stream } });
    const responses = await Promise.all(REQUESTS.map((entry) => fastify.inject(withToken(fastify, entry))));

    assertRefused(responses, OUTAGE, REQUESTS.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), REQUESTS.map(() => [REFUSED_CONNECTION]));
  });

  test('with Redis alive and the database down, null, a name of any script with a hyphen or an apostrophe inside, a name or an email with spaces around it, and on one\'s own profile a language and a time zone by its old name pass the validation of either route of a change: each reaches the database and answers the 500 of its outage', async (t) => {
    const sink = createLogSink();
    const fastify = await buildOpenApp(t, { logger: { level: 'error', stream: sink.stream } });
    const manager = issueFor(fastify, MANAGER);
    const owner = issueFor(fastify, NO_SCOPES);
    const entries = [
      ['PATCH /:id clearing the email', USER_URL, { email: null }, manager],
      ['PATCH /:id clearing both names', USER_URL, { firstName: null, lastName: null }, manager],
      ['PATCH /:id of names with a hyphen and an apostrophe', USER_URL, { firstName: JOINED_NAME, lastName: APOSTROPHE_NAME }, manager],
      ['PATCH /:id of an email in capitals with spaces around it', USER_URL, { email: PADDED_EMAIL }, manager],
      ['PATCH /me of a name of another script', ME_URL, { firstName: CYRILLIC_NAME }, owner],
      ['PATCH /me of a name with spaces around it', ME_URL, { lastName: PADDED_NAME }, owner],
      ['PATCH /me clearing a name', ME_URL, { lastName: null }, owner],
      ['PATCH /me removing the avatar', ME_URL, { avatar: null }, owner],
      ['PATCH /me of a language and a time zone by its old name', ME_URL, { locale: 'en', timezone: OLD_ZONE_NAME }, owner],
      ['PATCH /me clearing the language and the time zone', ME_URL, { locale: null, timezone: null }, owner],
    ];
    const responses = await injectPatches(fastify, entries);

    assertRefused(responses, OUTAGE, entries.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), entries.map(() => [REFUSED_CONNECTION]));
  });

  test('with Redis alive and the database down, PATCH /me takes as a form what it takes as JSON: a name with a photo, a photo alone, the text null of the avatar, and a language beside the text null of the time zone each reach the database and answer the 500 of its outage, and no photo stays in the storage root', async (t) => {
    const sink = createLogSink();
    const { fastify, root } = await buildUploadApp(buildOpenApp, t, { logger: { level: 'error', stream: sink.stream } });
    const { headers } = issueFor(fastify, NO_SCOPES);
    const forms = [
      ['a name with a photo', [textPart('firstName', CYRILLIC_NAME), avatarPart(PHOTO)]],
      ['a photo alone', [avatarPart(PHOTO)]],
      ['the text null of the avatar', [textPart('avatar', 'null')]],
      ['a language beside the text null of the time zone', [textPart('locale', 'uk'), textPart('timezone', 'null')]],
    ];
    const responses = await mapSeries(forms, ([, parts]) => fastify.inject(patchMeForm(headers, parts)));

    assertRefused(responses, OUTAGE, forms.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), forms.map(() => [REFUSED_CONNECTION]));
    assert.deepEqual(await listStored(root), []);
  });
});

describe('routes of users: what they refuse before the database', () => {
  test('nobody changes, deletes, blocks or unblocks themselves through the routes of a manager, a holder of users:manage or of full access: 403 while the database is down', async (t) => {
    const fastify = await buildOpenApp(t);
    const entries = [MANAGER, FULL_ACCESS].flatMap((scopes) => listSelfChanges(issueFor(fastify, scopes)));
    const responses = await Promise.all(entries.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, FORBIDDEN, entries.map(([name]) => name));
  });

  test('an id that is not a UUID in lower case is 404 on every route of one user while the database is down, the capitals of a UUID too: a user has one address', async (t) => {
    const fastify = await buildOpenApp(t);
    const { headers } = issueFor(fastify, MANAGER);
    const entries = [BAD_ID, CAPITAL_ID].flatMap((id) => listUserRequests(id).map(([name, request]) => [`${name} of ${id}`, withHeaders(request, headers)]));
    const responses = await Promise.all(entries.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, NOT_FOUND, entries.map(([name]) => name));
  });

  test('a change that names nothing its route takes is 409 NO_CHANGES while the database is down: the id, the status, the confirmation of the email, the language, the time zone and an unknown key are dropped, never written, and so are the email and the status on one\'s own profile', async (t) => {
    const fastify = await buildOpenApp(t);
    const manager = issueFor(fastify, MANAGER);
    const owner = issueFor(fastify, NO_SCOPES);
    const entries = [
      ['PATCH /:id of nothing', USER_URL, {}, manager],
      ['PATCH /:id of the id', USER_URL, { id: uuidv7() }, manager],
      ['PATCH /:id of the status', USER_URL, { status: USER_STATUS.BLOCKED }, manager],
      ['PATCH /:id of the confirmation of the email', USER_URL, { emailVerifiedAt: userSchema.example.emailVerifiedAt }, manager],
      ['PATCH /:id of the language and the time zone', USER_URL, pick(userSchema.example, ['locale', 'timezone']), manager],
      ['PATCH /:id of an unknown key', USER_URL, { isAdmin: true }, manager],
      ['PATCH /me of nothing', ME_URL, {}, owner],
      ['PATCH /me of the email', ME_URL, { email: userSchema.example.email }, owner],
      ['PATCH /me of the status', ME_URL, { status: USER_STATUS.BLOCKED }, owner],
    ];
    const responses = await injectPatches(fastify, entries);

    assertRefused(responses, UNCHANGED, entries.map(([name]) => name));
  });

  test('a name that is not one word of letters is 422 of the format person-name on either route of a change, a value of a wrong type 422 of its type, an email that is no address 422 of the format email, and on one\'s own profile a language no template is written in 422 of the list and a time zone the engine does not know 422 of the format time-zone, or of maxLength past its column, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t);
    const manager = issueFor(fastify, MANAGER);
    const owner = issueFor(fastify, NO_SCOPES);
    const entries = [
      ['PATCH /:id of a title', USER_URL, manager, {
        column: 'firstName', columnValue: TITLED_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
      ['PATCH /:id of a digit', USER_URL, manager, {
        column: 'lastName', columnValue: DIGIT_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
      ['PATCH /:id of an emoji', USER_URL, manager, {
        column: 'firstName', columnValue: EMOJI_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
      ['PATCH /:id of no address', USER_URL, manager, {
        column: 'email', columnValue: NOT_AN_ADDRESS, operator: 'format', operatorValue: EMAIL_FORMAT,
      }],
      ['PATCH /:id of a number', USER_URL, manager, {
        column: 'firstName', columnValue: NOT_TEXT, operator: 'type', operatorValue: NULLABLE_TEXT,
      }],
      ['PATCH /me of a title', ME_URL, owner, {
        column: 'lastName', columnValue: TITLED_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
      ['PATCH /me of an emoji', ME_URL, owner, {
        column: 'firstName', columnValue: EMOJI_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
      ['PATCH /me of a number', ME_URL, owner, {
        column: 'lastName', columnValue: NOT_TEXT, operator: 'type', operatorValue: NULLABLE_TEXT,
      }],
      ['PATCH /me of a language no template is written in', ME_URL, owner, {
        column: 'locale', columnValue: UNKNOWN_LOCALE, operator: 'enum', operatorValue: LOCALES,
      }],
      ['PATCH /me of a time zone the engine does not know', ME_URL, owner, {
        column: 'timezone', columnValue: UNKNOWN_ZONE, operator: 'format', operatorValue: TIME_ZONE_FORMAT,
      }],
      ['PATCH /me of a time zone longer than its column', ME_URL, owner, {
        column: 'timezone', columnValue: LONG_ZONE, operator: 'maxLength', operatorValue: TIME_ZONE_COLUMN_LENGTH,
      }],
    ];
    const responses = await injectPatches(fastify, entries.map(([name, url, token, { column, columnValue }]) => [name, url, { [column]: columnValue }, token]));

    assert.deepEqual(
      responses.map((response, index) => [entries[index][0], describeAnswer(response)]),
      responses.map((response, index) => [entries[index][0], describeInvalid(response, entries[index][3])]),
    );
  });

  test('PATCH /me takes no text in the avatar, which would name a file of somebody else: a string is 422 of the type null as JSON and of the constant null as a field of a form, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t);
    const { headers } = issueFor(fastify, NO_SCOPES);
    const [json, form] = await Promise.all([
      fastify.inject({
        method: 'PATCH', url: ME_URL, headers, payload: { avatar: STRANGER_KEY },
      }),
      fastify.inject(patchMeForm(headers, [textPart('avatar', STRANGER_KEY)])),
    ]);

    assert.deepEqual(describeAnswer(json), describeInvalid(json, {
      column: 'avatar', columnValue: STRANGER_KEY, operator: 'type', operatorValue: 'null',
    }));
    assert.deepEqual(describeAnswer(form), describeInvalid(form, {
      column: 'avatar', columnValue: STRANGER_KEY, operator: 'const', operatorValue: null,
    }));
  });

  test('PATCH /me refuses with 422 of its field a program renamed a.png and sent as image/png, a file over 5 MB and a name that is none beside a photo, while the database is down: no file stays in the storage root', async (t) => {
    const { fastify, root } = await buildUploadApp(buildOpenApp, t);
    const { headers } = issueFor(fastify, NO_SCOPES);
    const forms = [
      [[avatarPart(PROGRAM, { filename: 'a.png' })], {
        column: 'avatar', columnValue: null, operator: FILE_CHECK.MIME, operatorValue: IMAGE_INPUT_TYPES,
      }],
      [[avatarPart(OVERSIZED, { filename: 'big.png' })], {
        column: 'avatar', columnValue: null, operator: FILE_CHECK.MAX_SIZE, operatorValue: AVATAR_MAX_SIZE,
      }],
      [[textPart('firstName', TITLED_NAME), avatarPart(PHOTO)], {
        column: 'firstName', columnValue: TITLED_NAME, operator: 'format', operatorValue: NAME_FORMAT,
      }],
    ];
    const responses = await mapSeries(forms, ([parts]) => fastify.inject(patchMeForm(headers, parts)));

    assert.deepEqual(responses.map((response) => describeAnswer(response)), responses.map((response, index) => describeInvalid(response, forms[index][1])));
    assert.deepEqual(await listStored(root), []);
  });

  test('PATCH /me takes an avatar up to avatarMaxSize of config.upload: below 5 MB there, a file past it is refused with that size', async (t) => {
    const { fastify, root } = await buildUploadApp(buildOpenApp, t, { upload: { avatarMaxSize: SMALL_AVATAR_MAX_SIZE } });
    const { headers } = issueFor(fastify, NO_SCOPES);
    const maxSize = convertStringToBytes(SMALL_AVATAR_MAX_SIZE);
    const response = await fastify.inject(patchMeForm(headers, [avatarPart(Buffer.alloc(maxSize + KB, 1), { filename: 'big.png' })]));

    assert.deepEqual(describeAnswer(response), describeInvalid(response, {
      column: 'avatar', columnValue: null, operator: FILE_CHECK.MAX_SIZE, operatorValue: maxSize,
    }));
    assert.deepEqual(await listStored(root), []);
  });
});

describe('routes of users: what they say', () => {
  test('in dev mode the spec documents each under the tag Users with its scopes as role names of the cookie and of the Bearer header, with 401 and 403, and a 409 of exactly the codes its route answers with: none on a read and on an unblock', async (t) => {
    const operations = await readDocumentedOperations(t, USERS_URL);
    const own = bothWays([]);
    const reading = [...bothWays(['users:read']), ...bothWays(['users:manage'])];
    const changing = bothWays(['users:manage']);

    assert.deepEqual(operations.map(([name, operation]) => [name, operation.security]), [
      [`GET ${ME_URL}`, own],
      [`PATCH ${ME_URL}`, own],
      [`DELETE ${ME_URL}`, own],
      [`GET ${USERS_URL}`, reading],
      [`GET ${DOCUMENTED_USER_URL}`, reading],
      [`PATCH ${DOCUMENTED_USER_URL}`, changing],
      [`DELETE ${DOCUMENTED_USER_URL}`, changing],
      [`POST ${DOCUMENTED_USER_URL}/block`, changing],
      [`POST ${DOCUMENTED_USER_URL}/unblock`, changing],
    ]);
    assert.deepEqual(
      operations.map(([name, { tags, responses }]) => [name, tags, responses['401']?.description, responses['403']?.description]),
      operations.map(([name]) => [name, USERS_TAGS, UNAUTHORIZED_DESCRIPTION, FORBIDDEN_DESCRIPTION]),
    );
    assert.deepEqual(
      operations
        .filter(([, { responses }]) => Object.hasOwn(responses, '409'))
        .map(([name, { responses }]) => [name, responses['409'].description, responses['409'].content[MEDIA_TYPE.JSON].example]),
      [
        [`PATCH ${ME_URL}`, 'Conflict: NO_CHANGES', UNCHANGED_EXAMPLE],
        [`DELETE ${ME_URL}`, 'Conflict: GROUP_PROTECTED', PROTECTED_EXAMPLE],
        [`PATCH ${DOCUMENTED_USER_URL}`, 'Conflict: NO_CHANGES', UNCHANGED_EXAMPLE],
        [`DELETE ${DOCUMENTED_USER_URL}`, 'Conflict: GROUP_PROTECTED', PROTECTED_EXAMPLE],
        [`POST ${DOCUMENTED_USER_URL}/block`, 'Conflict: GROUP_PROTECTED', PROTECTED_EXAMPLE],
      ],
    );
  });

  test('in dev mode the spec documents the fields a change takes, the names in the format person-name, the time zone of one\'s own profile in the format time-zone and the avatar as null alone in JSON, and what each answer holds: a row of the list seven fields of a user, a user every field of its schema, a deletion no body', async (t) => {
    const operations = await readDocumentedOperations(t, USERS_URL);
    const bodies = operations
      .filter(([, { requestBody }]) => requestBody !== undefined)
      .map(([name, { requestBody }]) => [name, readJsonSchema(requestBody)]);
    const user = { type: 'object', properties: userSchema.properties };
    const rows = { type: 'array', items: { type: 'object', properties: pick(userSchema.properties, LIST_FIELDS) } };

    assert.deepEqual(bodies, [
      [`PATCH ${ME_URL}`, {
        type: 'object',
        properties: { ...pick(userSchema.properties, PROFILE_FIELDS), avatar: AVATAR_JSON_FIELD },
        additionalProperties: false,
      }],
      [`PATCH ${DOCUMENTED_USER_URL}`, { type: 'object', properties: pick(userSchema.properties, MANAGED_FIELDS), additionalProperties: false }],
    ]);
    assert.deepEqual(bodies.map(([name, schema]) => [name, readFormats(schema)]), [
      [`PATCH ${ME_URL}`, [['firstName', NAME_FORMAT], ['lastName', NAME_FORMAT], ['locale', undefined], ['timezone', TIME_ZONE_FORMAT], ['avatar', undefined]]],
      [`PATCH ${DOCUMENTED_USER_URL}`, [['email', EMAIL_FORMAT], ['firstName', NAME_FORMAT], ['lastName', NAME_FORMAT]]],
    ]);
    assert.deepEqual(operations.map(([name, { responses }]) => [name, readSuccess(responses)]), [
      [`GET ${ME_URL}`, ['200', user]],
      [`PATCH ${ME_URL}`, ['200', user]],
      [`DELETE ${ME_URL}`, ['204', undefined]],
      [`GET ${USERS_URL}`, ['200', rows]],
      [`GET ${DOCUMENTED_USER_URL}`, ['200', user]],
      [`PATCH ${DOCUMENTED_USER_URL}`, ['200', user]],
      [`DELETE ${DOCUMENTED_USER_URL}`, ['204', undefined]],
      [`POST ${DOCUMENTED_USER_URL}/block`, ['200', user]],
      [`POST ${DOCUMENTED_USER_URL}/unblock`, ['200', user]],
    ]);
  });

  test('in dev mode the spec documents a form beside JSON on PATCH /me alone, of the same fields with the avatar as a file picker for an image of at most 5 MB, and the avatar of a user as the URI of a file or null', async (t) => {
    const operations = await readDocumentedOperations(t, USERS_URL);
    const forms = operations
      .filter(([, { requestBody }]) => requestBody?.content?.[MEDIA_TYPE.FORM_DATA] !== undefined)
      .map(([name, { requestBody: { content } }]) => [name, Object.keys(content), content[MEDIA_TYPE.FORM_DATA].schema]);

    assert.deepEqual(forms, [[`PATCH ${ME_URL}`, [MEDIA_TYPE.JSON, MEDIA_TYPE.FORM_DATA], {
      type: 'object',
      properties: { ...pick(userSchema.properties, PROFILE_FIELDS), avatar: AVATAR_FORM_FIELD },
      additionalProperties: false,
    }]]);
    assert.deepEqual(pick(userSchema.properties.avatarUrl, ['type', 'format']), { type: ['string', 'null'], format: 'uri' });
  });

  test('in dev mode the spec documents the query of the list, its filters, its order with newest first by default and its page, and the id in the path of each route of one user', async (t) => {
    const operations = await readDocumentedOperations(t, USERS_URL);
    const list = operations.find(([name]) => name === `GET ${USERS_URL}`)[1];
    const byId = [['path', 'id', true]];

    assert.deepEqual(operations.map(([name, { parameters }]) => [name, readParameters(parameters)]), [
      [`GET ${ME_URL}`, []],
      [`PATCH ${ME_URL}`, []],
      [`DELETE ${ME_URL}`, []],
      [`GET ${USERS_URL}`, [
        ['query', 'firstName', false],
        ['query', 'status', false],
        ['query', 'createdAtFrom', false],
        ['query', 'createdAtTo', false],
        ['query', 'sort', false],
        ['query', 'limit', false],
        ['query', 'offset', false],
      ]],
      [`GET ${DOCUMENTED_USER_URL}`, byId],
      [`PATCH ${DOCUMENTED_USER_URL}`, byId],
      [`DELETE ${DOCUMENTED_USER_URL}`, byId],
      [`POST ${DOCUMENTED_USER_URL}/block`, byId],
      [`POST ${DOCUMENTED_USER_URL}/unblock`, byId],
    ]);
    assert.deepEqual(pick(list.parameters.find(({ name }) => name === 'sort').schema, ['enum', 'default']), LIST_ORDER);
  });

  test('what a handler would hand out by mistake never reaches the body: a user is every field of its schema, a row of the list seven of them', async (t) => {
    const fastify = await buildDownApp(t);
    const extra = { passwordHash: 'row-secret', providerUserId: 'provider-subject' };
    const user = userSchema.example;

    fastify.get(`${LEAKS_URL}/:id`, { schema: getUserSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...user, ...extra }));
    fastify.get(LEAKS_URL, { schema: getUsersSchema, security: PUBLIC }, (request, reply) => reply.list({ data: [{ ...user, ...extra }] }));

    const [one, list] = await Promise.all([
      fastify.inject(`${LEAKS_URL}/${user.id}`),
      fastify.inject(LEAKS_URL),
    ]);

    assert.deepEqual(one.json(), successBody(one, user));
    assert.deepEqual(list.json(), successBody(list, [pick(user, LIST_FIELDS)]));
  });
});

describe('routes of users: an email confirmed by a code, where they are', () => {
  test('without the settings of SMTP the folder declares none of them, and each path is the 404 of an unknown one to a signed-in user and to a guest: a frontend reads there that this server sends no email', async (t) => {
    const fastify = await buildDownApp(t);
    const routes = await listDeclaredRoutes(fastify, useUserRoutes, MOVED_PREFIX);
    const { headers } = issueFor(fastify, NO_SCOPES);
    const [signedIn, guest, heads] = await Promise.all([
      injectAs(fastify, { headers }, EMAIL_REQUESTS),
      Promise.all(EMAIL_REQUESTS.map(([, request]) => fastify.inject(request))),
      injectAs(fastify, { headers }, EMAIL_HEAD_REQUESTS),
    ]);

    assert.deepEqual(routes.filter((route) => isEmailRoute(route)), []);
    assertRefused([...signedIn, ...guest], NOT_FOUND, [...EMAIL_REQUESTS, ...EMAIL_REQUESTS].map(([name]) => name));
    assertHeadsRefused(heads, NOT_FOUND, EMAIL_HEAD_REQUESTS.map(([name]) => name));
  });

  test('with the settings of SMTP the folder declares, beside the routes it always has, GET /me/email/code with its HEAD twin, POST /me/email/code and PUT /me/email for any signed-in user, the POST and the PUT each with a limit of its own, contactCode and contactCheck of config.rateLimit.routes, all by the contract', async (t) => {
    const fastify = await buildDownApp(t, { env: SMTP_ENV });
    const routes = await listDeclaredRoutes(fastify, useUserRoutes, MOVED_PREFIX);
    const always = await listDeclaredRoutes(await buildDownApp(t), useUserRoutes, MOVED_PREFIX);
    const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

    assert.deepEqual(describeRoutes(routes.filter((route) => isEmailRoute(route))), [
      ['GET', `${MOVED_EMAIL_URL}/code`, OWN],
      ['HEAD', `${MOVED_EMAIL_URL}/code`, OWN],
      ['POST', `${MOVED_EMAIL_URL}/code`, { auth: true, rateLimit: contactCode }],
      ['PUT', MOVED_EMAIL_URL, { auth: true, rateLimit: contactCheck }],
    ]);
    assert.deepEqual(describeRoutes(routes.filter((route) => !isEmailRoute(route))), describeRoutes(always));
    routes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('the limits are 3 codes sent a minute and 5 codes typed, enough for every attempt a code takes', async (t) => {
    const fastify = await buildDownApp(t, { env: SMTP_ENV });
    const { contactCode, contactCheck } = fastify.config.rateLimit.routes;

    assert.deepEqual(contactCode, { max: 3, window: '1m' });
    assert.deepEqual(contactCheck, { max: 5, window: '1m' });
    assert.equal(contactCheck.max >= fastify.config.verification.maxAttempts, true);
  });

  test('the app does not start, with the settings of SMTP or without, when a code takes more attempts than contactCheck takes requests: the limiter would refuse a code the database still takes', async (t) => {
    const { contactCheck } = createTestConfig().rateLimit.routes;
    const verification = { maxAttempts: contactCheck.max + 1 };

    await Promise.all([{}, SMTP_ENV].map((env) => assert.rejects(
      buildDownApp(t, { env, verification }),
      (error) => error instanceof TypeError && CONTACT_CHECK_REFUSAL.test(error.message),
    )));
  });
});

describe('routes of users: an email confirmed by a code, who may call them', () => {
  test('a guest gets 401 that names the Bearer scheme from each, before a body over bodyLimit, invalid JSON or a body its validation refuses is looked at', async (t) => {
    const fastify = await buildDownApp(t, { env: SMTP_ENV });
    const requests = [...EMAIL_REQUESTS, ...listBadBodies(fastify, EMAIL_BODY_REQUESTS, 'email'), ...EMAIL_WRONG_BODIES];
    const responses = await Promise.all(requests.map(([, request]) => fastify.inject(request)));
    const heads = await Promise.all(EMAIL_HEAD_REQUESTS.map(([, request]) => fastify.inject(request)));

    assertRefused(responses, UNAUTHENTICATED, requests.map(([name]) => name));
    assertHeadsRefused(heads, UNAUTHENTICATED, EMAIL_HEAD_REQUESTS.map(([name]) => name));
  });

  test('a signed-in user needs no scope: with Redis and the database down a token with none passes the guard as far as the check of its session, which answers 503 with Retry-After', async (t) => {
    const fastify = await buildDownApp(t, { env: SMTP_ENV });
    const responses = await injectAs(fastify, issueFor(fastify, NO_SCOPES), EMAIL_REQUESTS);

    assertRefused(responses, UNAVAILABLE, EMAIL_REQUESTS.map(([name]) => name));
  });

  test('POST /me/email/code takes contactCode.max requests a minute and PUT /me/email contactCheck.max, each on a counter of its own kept for the user of the token wherever the user is: the requests the guard refuses count too, and another user behind the same address and a guest there keep their own', async (t) => {
    const fastify = await buildDownApp(t, { env: SMTP_ENV });
    const { contactCode, contactCheck } = fastify.config.rateLimit.routes;
    const anna = issueFor(fastify, NO_SCOPES).headers;
    const olha = issueFor(fastify, NO_SCOPES).headers;
    const sends = [
      ...repeat(contactCode.max + 1, ['Anna', { ...anna, ...from(CLIENT_IP) }]),
      ['Anna from another address', { ...anna, ...from(OTHER_CLIENT_IP) }],
      ['Olha behind the same address', { ...olha, ...from(CLIENT_IP) }],
      ['a guest behind the same address', from(CLIENT_IP)],
    ];
    const sent = await mapSeries(sends, ([, headers]) => fastify.inject({
      method: 'POST',
      url: EMAIL_CODE_URL,
      payload: { email: NEW_EMAIL },
      headers,
    }));
    const checked = await mapSeries(repeat(contactCheck.max + 1, { ...anna, ...from(CLIENT_IP) }), (headers) => fastify.inject({
      method: 'PUT',
      url: EMAIL_URL,
      payload: { email: NEW_EMAIL, code: CODE },
      headers,
    }));

    assert.deepEqual(sent.map((response, index) => [sends[index][0], response.statusCode]), [
      ...repeat(contactCode.max, ['Anna', 503]),
      ['Anna', 429],
      ['Anna from another address', 429],
      ['Olha behind the same address', 503],
      ['a guest behind the same address', 401],
    ]);
    assert.deepEqual(checked.map((response) => response.statusCode), [...repeat(contactCheck.max, 503), 429]);
    assert.deepEqual(describeLimited(sent[contactCode.max], contactCode.window), expectLimited(sent[contactCode.max]));
    assert.deepEqual(describeLimited(checked.at(-1), contactCheck.window), expectLimited(checked.at(-1)));
  });
});

describe('routes of users: an email confirmed by a code, what they refuse before the database', () => {
  test('with Redis alive and the database down, GET /me/email/code, POST /me/email/code of an email in capitals with spaces around it and PUT /me/email of a code with a leading zero pass the validation: each reaches the database and answers the 500 of its outage', async (t) => {
    const sink = createLogSink();
    const fastify = await buildOpenApp(t, { env: SMTP_ENV, logger: { level: 'error', stream: sink.stream } });
    const entries = [
      ['GET /me/email/code', { method: 'GET', url: EMAIL_CODE_URL }],
      ['POST /me/email/code of an email in capitals with spaces around it', { method: 'POST', url: EMAIL_CODE_URL, payload: { email: PADDED_EMAIL } }],
      ['PUT /me/email of a code with a leading zero', { method: 'PUT', url: EMAIL_URL, payload: { email: PADDED_EMAIL, code: CODE } }],
    ];
    const responses = await injectAs(fastify, issueFor(fastify, NO_SCOPES), entries);

    assertRefused(responses, OUTAGE, entries.map(([name]) => name));
    assert.deepEqual(readFailureLines(sink, responses), entries.map(() => [REFUSED_CONNECTION]));
  });

  test('an email that is null, left out or no address is 422 on either, and on PUT /me/email a code left out or other than a text of exactly six digits, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t, { env: SMTP_ENV });
    const entries = [
      ['POST of a null email', EMAIL_CODE_URL, { email: null }, createEntry('email', null, 'type', 'string')],
      ['POST without an email', EMAIL_CODE_URL, {}, createEntry('email', null, 'required', null)],
      ['POST of no address', EMAIL_CODE_URL, { email: NOT_AN_ADDRESS }, createEntry('email', NOT_AN_ADDRESS, 'format', 'email')],
      ['PUT of a null email', EMAIL_URL, { email: null, code: CODE }, createEntry('email', null, 'type', 'string')],
      ['PUT without an email', EMAIL_URL, { code: CODE }, createEntry('email', null, 'required', null)],
      ['PUT of no address', EMAIL_URL, { email: NOT_AN_ADDRESS, code: CODE }, createEntry('email', NOT_AN_ADDRESS, 'format', 'email')],
      ['PUT without a code', EMAIL_URL, { email: NEW_EMAIL }, createEntry('code', null, 'required', null)],
      ['PUT of a code as a number', EMAIL_URL, { email: NEW_EMAIL, code: Number(CODE) }, createEntry('code', Number(CODE), 'type', 'string')],
      ['PUT of a code of seven digits', EMAIL_URL, { email: NEW_EMAIL, code: `${CODE}0` }, createEntry('code', `${CODE}0`, 'maxLength', CODE_LENGTH)],
      ['PUT of a code with a letter', EMAIL_URL, { email: NEW_EMAIL, code: LETTER_CODE }, createEntry('code', LETTER_CODE, 'pattern', CODE_PATTERN)],
      ['PUT of a code with a space', EMAIL_URL, { email: NEW_EMAIL, code: SPACED_CODE }, createEntry('code', SPACED_CODE, 'pattern', CODE_PATTERN)],
      ['PUT of a code of digits of another script', EMAIL_URL, { email: NEW_EMAIL, code: FOREIGN_DIGITS_CODE }, createEntry('code', FOREIGN_DIGITS_CODE, 'pattern', CODE_PATTERN)],
    ];
    const responses = await injectAs(fastify, issueFor(fastify, NO_SCOPES), entries.map(([name, url, payload]) => [name, {
      method: url === EMAIL_URL ? 'PUT' : 'POST',
      url,
      payload,
    }]));

    assert.deepEqual(
      responses.map((response, index) => [entries[index][0], describeAnswer(response)]),
      responses.map((response, index) => [entries[index][0], describeInvalid(response, entries[index][3])]),
    );
  });

  test('a code of five digits on PUT /me/email is 422 of both its length and its pattern, while the database is down', async (t) => {
    const fastify = await buildOpenApp(t, { env: SMTP_ENV });
    const { headers } = issueFor(fastify, NO_SCOPES);
    const code = CODE.slice(1);
    const response = await fastify.inject({
      method: 'PUT',
      url: EMAIL_URL,
      payload: { email: NEW_EMAIL, code },
      headers,
    });
    const { validation } = response.json();

    assert.equal(response.statusCode, 422);
    assert.deepEqual(validation.toSorted((left, right) => left.operator.localeCompare(right.operator)), [
      createEntry('code', code, 'minLength', CODE_LENGTH),
      createEntry('code', code, 'pattern', CODE_PATTERN),
    ]);
  });
});

describe('routes of users: an email confirmed by a code, what they say', () => {
  test('in dev mode with the settings of SMTP the spec documents the three under the tag Users for any signed-in user, each with 429, and a 409 of exactly the codes its route answers with: that of PUT /me/email with the attempts a code has left in its data', async (t) => {
    const operations = await readEmailOperations(t);
    const [, put] = operations.find(([name]) => name === `PUT ${EMAIL_URL}`);
    const conflict = put.responses['409'].content[MEDIA_TYPE.JSON];

    assert.deepEqual(operations.map(([name, operation]) => [name, operation.tags, operation.security]), [
      [`GET ${EMAIL_CODE_URL}`, USERS_TAGS, bothWays([])],
      [`POST ${EMAIL_CODE_URL}`, USERS_TAGS, bothWays([])],
      [`PUT ${EMAIL_URL}`, USERS_TAGS, bothWays([])],
    ]);
    assert.deepEqual(
      operations.map(([name, { responses }]) => [name, responses['409'].description, responses['429'].description]),
      operations.map(([name]) => [name, CONFLICT_DESCRIPTIONS[name], TOO_MANY_DESCRIPTION]),
    );
    assert.deepEqual(pick(conflict.example, ['status', 'code', 'message']), { status: 'error', code: 'CODE_INVALID', message: 'Code is wrong' });
    assert.deepEqual(Object.keys(conflict.example.data), ['attemptsLeft']);
    assert.equal(Number.isInteger(conflict.example.data.attemptsLeft), true);
    assert.deepEqual(pick(conflict.schema.properties.data.properties.attemptsLeft, ['type', 'minimum']), { type: 'integer', minimum: 0 });
  });

  test('in dev mode with the settings of SMTP the spec documents the bodies, an email that is never null and a code of exactly six digits, both required, and what each answer holds: the state of a code, the waits of a code sent and the user whose email is never null', async (t) => {
    const operations = await readEmailOperations(t);
    const bodies = Object.fromEntries(operations
      .filter(([, { requestBody }]) => requestBody !== undefined)
      .map(([name, { requestBody }]) => [name, readJsonSchema(requestBody)]));
    const put = bodies[`PUT ${EMAIL_URL}`];
    const successes = Object.fromEntries(operations.map(([name, { responses }]) => [name, readSuccess(responses)]));
    const [stateCode, state] = successes[`GET ${EMAIL_CODE_URL}`];

    assert.deepEqual(Object.keys(bodies), [`POST ${EMAIL_CODE_URL}`, `PUT ${EMAIL_URL}`]);
    assert.deepEqual(bodies[`POST ${EMAIL_CODE_URL}`], {
      type: 'object',
      properties: { email: ADDRESS_FIELD },
      required: ['email'],
      additionalProperties: false,
    });
    assert.deepEqual(omit(put, ['properties']), { type: 'object', required: ['email', 'code'], additionalProperties: false });
    assert.deepEqual(omit(put.properties, ['code']), { email: ADDRESS_FIELD });
    assert.deepEqual(pick(put.properties.code, ['type', 'minLength', 'maxLength', 'pattern']), {
      type: 'string',
      minLength: CODE_LENGTH,
      maxLength: CODE_LENGTH,
      pattern: CODE_PATTERN,
    });
    assert.equal(stateCode, '200');
    assert.deepEqual(Object.keys(state.properties), ['expiresIn', 'resendIn', 'attemptsLeft', 'delivery']);
    assert.deepEqual(state.properties.delivery.enum, DELIVERY_STATES);
    assert.deepEqual(successes[`POST ${EMAIL_CODE_URL}`], ['200', { type: 'object', properties: pick(state.properties, ['expiresIn', 'resendIn']) }]);
    assert.deepEqual(successes[`PUT ${EMAIL_URL}`], ['200', { type: 'object', properties: { ...userSchema.properties, email: ADDRESS_FIELD } }]);
  });

  test('what a handler would hand out by mistake never reaches the body: the state of a code and a code sent hold neither the code nor its hash, a confirmation every field of a user', async (t) => {
    const fastify = await buildDownApp(t);
    const extra = { code: CODE, codeHash: 'row-secret', userId: uuidv7() };
    const state = {
      expiresIn: 600,
      resendIn: 60,
      attemptsLeft: 3,
      delivery: 'sent',
    };
    const user = { ...userSchema.example, email: NEW_EMAIL };

    fastify.get(`${LEAKS_URL}/email-code`, { schema: getEmailCodeSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...state, ...extra }));
    fastify.post(`${LEAKS_URL}/email-code`, { schema: postEmailCodeSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...state, ...extra }));
    fastify.put(`${LEAKS_URL}/email`, { schema: putEmailSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...user, ...extra, passwordHash: 'row-secret' }));

    const [read, sent, confirmed] = await Promise.all([
      fastify.inject(`${LEAKS_URL}/email-code`),
      fastify.inject({ method: 'POST', url: `${LEAKS_URL}/email-code`, payload: { email: NEW_EMAIL } }),
      fastify.inject({ method: 'PUT', url: `${LEAKS_URL}/email`, payload: { email: NEW_EMAIL, code: CODE } }),
    ]);

    assert.deepEqual(read.json(), successBody(read, state));
    assert.deepEqual(sent.json(), successBody(sent, pick(state, ['expiresIn', 'resendIn'])));
    assert.deepEqual(confirmed.json(), successBody(confirmed, user));
  });
});
