import { createIdempotencyConfig } from '#config/idempotency.js';
import {
  assertIdempotencyConfig,
  createIdempotencyGuard,
  IDEMPOTENCY_CLAIM,
  IDEMPOTENCY_KEY,
  readIdempotencyKey,
} from '#core/idempotency/index.js';
import { createLogger } from '#core/logger/index.js';
import { createEnvelope } from '#core/response/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { assertAppError, typeErrorOf } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const CONFIG = createTestConfig();
const SECTION = CONFIG.idempotency;

const KEY = '7c1f2a9e-4b3d-4c8a-9f6e-2d5b8a1c3e70';
const QUOTED_KEY = '"8e03978e-40d5-43e8-bc93-6894a57f9324"';
const ROUTE_URL = '/api/v1/items';
const USER_ID = uuidv7();

const BAD_REQUEST = Object.freeze({ code: ERROR_CODE.BAD_REQUEST_ERROR, statusCode: 400 });
const IN_PROGRESS = Object.freeze({ code: ERROR_CODE.REQUEST_IN_PROGRESS, statusCode: 409 });
const REUSED = Object.freeze({ code: ERROR_CODE.IDEMPOTENCY_KEY_REUSED, statusCode: 409 });

const DURATIONS_MESSAGE = 'config.idempotency requires ttl, lease, retryAfter to be above zero';
const COUNTS_MESSAGE = 'config.idempotency requires keyMaxLength, answerMaxBytes, memoryMaxEntries to be positive integers';
const LEASE_MESSAGE = 'config.idempotency requires lease to be above twice db.transactionTimeout: a transaction with retry runs its second attempt under a deadline of its own, and a retry that claims the key meanwhile runs the request again';
const SECTIONS_MESSAGE = 'assertIdempotencyConfig(idempotencyConfig, dbConfig) requires the idempotency and the db sections of the config';
const GUARD_MESSAGE = 'createIdempotencyGuard({ config, redis }) requires config.idempotency and a client of createRedis(), or null for none';

const REPLAYED_MESSAGE = 'Idempotent request replayed';
const UNKEPT_MESSAGE = 'Idempotent answer was not kept: it is no envelope or larger than config.idempotency.answerMaxBytes, and its retry runs again';
const PAST_SEND_MESSAGE = 'Idempotent answer went out past onSend and was not kept: its retry runs again';
const CEILING_MESSAGE = 'readIdempotencyKey(headers, maxLength) requires the ceiling of a key, a positive integer';

// Two bytes in UTF-8 and one character: an answer of these fits answerMaxBytes in characters, and not in bytes.
const MULTIBYTE_LETTER = 'ї';
const MULTIBYTE_COUNT = 9000;

// Well past a lease and a ttl of SHORT, on the clock of the process the memory runs on.
const SHORT = '0.05s';
const PAST_SHORT_MS = 120;

function openGuard(section = {}) {
  const sink = createLogSink();
  const log = createLogger({ level: 'info', stream: sink.stream });
  const guard = createIdempotencyGuard({ config: { ...SECTION, ...section }, redis: null });

  function createRequest({
    key = KEY,
    userId = USER_ID,
    method = 'POST',
    url = ROUTE_URL,
    params = {},
    query = {},
    body = { name: 'Anna' },
  } = {}) {
    const request = {
      id: uuidv7(),
      method,
      routeOptions: { url },
      headers: key === null ? {} : { [HEADER.IDEMPOTENCY_KEY]: key },
      user: { id: userId },
      params,
      query,
      body,
      log,
      [IDEMPOTENCY_KEY]: null,
      [IDEMPOTENCY_CLAIM]: null,
    };

    guard.checkKey(request);

    return request;
  }

  return { guard, sink, createRequest };
}

function isMalformedKeyError(error) {
  assertAppError(error, BAD_REQUEST);
  assert.deepEqual(error.cause, { header: HEADER.IDEMPOTENCY_KEY, maxLength: SECTION.keyMaxLength });

  return true;
}

function toEnvelopeText(sections, requestId) {
  return JSON.stringify(createEnvelope({ ...sections, requestId }));
}

// The first run of a request, answered: its retry has something to replay.
async function answerFirst(opened, statusCode, sections, request = opened.createRequest()) {
  assert.equal(await opened.guard.claim(request), null);
  assert.equal(opened.guard.settle(request, statusCode, sections === null ? undefined : toEnvelopeText(sections, request.id)), true);

  return request;
}

describe('assertIdempotencyConfig', () => {
  test('takes the section of the config beside that of the database', () => {
    assert.equal(assertIdempotencyConfig(SECTION, CONFIG.db), true);
    assert.deepEqual(createIdempotencyConfig(), SECTION);
  });

  test('refuses what is not both sections', () => {
    [[undefined, CONFIG.db], [SECTION, undefined], [null, null], ['1h', CONFIG.db]].forEach(([section, db]) => {
      assert.throws(() => assertIdempotencyConfig(section, db), typeErrorOf(SECTIONS_MESSAGE));
    });
  });

  test('refuses a duration that is not above zero or not one at all, and a count that is not a positive integer', () => {
    ['ttl', 'lease', 'retryAfter'].forEach((name) => {
      assert.throws(() => assertIdempotencyConfig({ ...SECTION, [name]: '0s' }, CONFIG.db), typeErrorOf(DURATIONS_MESSAGE), name);
      assert.throws(() => assertIdempotencyConfig({ ...SECTION, [name]: 'soon' }, CONFIG.db), typeErrorOf(/^convertStringToMs\(value\) requires/), name);
    });
    ['keyMaxLength', 'answerMaxBytes', 'memoryMaxEntries'].forEach((name) => {
      [0, -1, 1.5, '255', null, undefined].forEach((value) => {
        assert.throws(() => assertIdempotencyConfig({ ...SECTION, [name]: value }, CONFIG.db), typeErrorOf(COUNTS_MESSAGE), `${name} ${value}`);
      });
    });
  });

  test('refuses a lease within twice the deadline of a transaction, and takes one above it', () => {
    [['60s', '30s'], ['59s', '30s'], ['2m', '1m'], ['1m', '1m']].forEach(([lease, transactionTimeout]) => {
      assert.throws(() => assertIdempotencyConfig({ ...SECTION, lease }, { ...CONFIG.db, transactionTimeout }), typeErrorOf(LEASE_MESSAGE), lease);
    });
    assert.equal(assertIdempotencyConfig({ ...SECTION, lease: '61s' }, { ...CONFIG.db, transactionTimeout: '30s' }), true);
  });
});

describe('readIdempotencyKey', () => {
  test('gives null without the header: the request runs unguarded', () => {
    assert.equal(readIdempotencyKey({}, SECTION.keyMaxLength), null);
    assert.equal(readIdempotencyKey(undefined, SECTION.keyMaxLength), null);
  });

  test('gives a key of printable ASCII up to the ceiling as it is, the quotes of the draft form included', () => {
    [KEY, QUOTED_KEY, '!', 'k'.repeat(SECTION.keyMaxLength)].forEach((key) => {
      assert.equal(readIdempotencyKey({ [HEADER.IDEMPOTENCY_KEY]: key }, SECTION.keyMaxLength), key);
    });
  });

  test('refuses with 400 BAD_REQUEST_ERROR an empty key, a space, a header sent twice, a character outside printable ASCII and a key over the ceiling', () => {
    ['', ' ', 'a b', `${KEY}, ${KEY}`, 'ключ', 'a\tb', 'k'.repeat(SECTION.keyMaxLength + 1), [KEY]].forEach((key) => {
      assert.throws(
        () => readIdempotencyKey({ [HEADER.IDEMPOTENCY_KEY]: key }, SECTION.keyMaxLength),
        isMalformedKeyError,
        JSON.stringify(key),
      );
    });
  });

  test('refuses a ceiling that is not a positive integer, which would let a key of any length through', () => {
    [undefined, 0, Number.NaN, '255', 1.5].forEach((maxLength) => {
      assert.throws(() => readIdempotencyKey({ [HEADER.IDEMPOTENCY_KEY]: KEY }, maxLength), typeErrorOf(CEILING_MESSAGE), String(maxLength));
    });
  });
});

describe('createIdempotencyGuard without Redis', () => {
  test('requires the section of the config, and a client of createRedis() or null', () => {
    [undefined, {}, { config: null }, { config: SECTION, redis: {} }, { config: SECTION, redis: 'redis' }].forEach((options) => {
      assert.throws(() => createIdempotencyGuard(options), typeErrorOf(GUARD_MESSAGE));
    });
  });

  test('refuses a section with a duration or a count nobody can read', () => {
    [[{ ...SECTION, ttl: '0s' }, DURATIONS_MESSAGE], [{ ...SECTION, answerMaxBytes: undefined }, COUNTS_MESSAGE], [{ ...SECTION, keyMaxLength: 0 }, COUNTS_MESSAGE]].forEach(([config, message]) => {
      assert.throws(() => createIdempotencyGuard({ config, redis: null }), typeErrorOf(message));
    });
  });

  test('claims by the key checkKey kept on the request, not by the headers: a request it never checked runs unguarded', async () => {
    const { guard, createRequest } = openGuard();
    const checked = createRequest();
    const unchecked = { ...createRequest(), [IDEMPOTENCY_KEY]: null };

    delete checked.headers[HEADER.IDEMPOTENCY_KEY];

    assert.equal(await guard.claim(checked), null);
    assert.equal(checked[IDEMPOTENCY_CLAIM].isSettled, false);
    assert.equal(await guard.claim(unchecked), null);
    assert.equal(unchecked[IDEMPOTENCY_CLAIM], null);
  });

  test('lets one of two claims of a key that come together run, and answers the other 409 REQUEST_IN_PROGRESS', async () => {
    const { guard, createRequest } = openGuard();
    const [first, second] = [createRequest(), createRequest()];
    const [claimed, refused] = await Promise.allSettled([guard.claim(first), guard.claim(second)]);

    assert.deepEqual(claimed, { status: 'fulfilled', value: null });
    assertAppError(refused.reason, IN_PROGRESS);
    assert.deepEqual(refused.reason.cause, { firstRequestId: first.id });
  });

  test('lets a request without a key through and holds nothing for it', async () => {
    const { guard, createRequest } = openGuard();
    const requests = [createRequest({ key: null }), createRequest({ key: null })];

    assert.deepEqual(await Promise.all(requests.map((request) => guard.claim(request))), [null, null]);
    assert.deepEqual(requests.map((request) => request[IDEMPOTENCY_CLAIM]), [null, null]);
    assert.deepEqual(requests.map((request) => guard.settle(request, 201, '{}')), [false, false]);
  });

  test('claims the key for the run that brings it first, and answers a retry while it runs with 409 REQUEST_IN_PROGRESS, Retry-After and the id of that run', async () => {
    const { guard, createRequest } = openGuard();
    const first = createRequest();

    assert.equal(await guard.claim(first), null);
    assert.equal(first[IDEMPOTENCY_CLAIM].isSettled, false);

    const error = await rejectionOf(guard.claim(createRequest()));

    assertAppError(error, IN_PROGRESS);
    assert.deepEqual(error.headers, { [HEADER.RETRY_AFTER]: '1' });
    assert.deepEqual(error.cause, { firstRequestId: first.id });
  });

  test('replays the first answer to a retry, the meta of the retry in its envelope, and logs the id of the first run', async () => {
    const opened = openGuard();
    const data = { id: uuidv7(), name: 'Anna' };
    const first = await answerFirst(opened, 201, { data });
    const retry = opened.createRequest();

    assert.deepEqual(await opened.guard.claim(retry), { statusCode: 201, body: toEnvelopeText({ data }, retry.id) });
    assert.equal(retry[IDEMPOTENCY_CLAIM], null);
    assert.deepEqual(findLogLines(opened.sink, REPLAYED_MESSAGE).map((line) => [line.level, line.idempotency]), [[LOG_LEVEL.INFO, { firstRequestId: first.id }]]);
  });

  test('keeps an answer of no body, and the refusals the handler decided: 403, 404, 409 with data and 422 with validation', async () => {
    const validation = [{
      column: 'slug', columnValue: 'staff', operator: 'unique', operatorValue: null,
    }];
    const answers = [
      [204, null],
      [200, { data: null }],
      [403, { code: ERROR_CODE.AUTHORIZATION_ERROR, message: 'Authorization error' }],
      [404, { code: ERROR_CODE.NOT_FOUND_ERROR, message: 'Not found' }],
      [409, { code: ERROR_CODE.CODE_INVALID, message: 'Code is wrong', data: { attemptsLeft: 2 } }],
      [422, { code: ERROR_CODE.VALIDATION_ERROR, message: 'Validation error', validation }],
    ];

    await Promise.all(answers.map(async ([statusCode, sections], index) => {
      const opened = openGuard();
      const key = `${KEY}-${index}`;

      await answerFirst(opened, statusCode, sections, opened.createRequest({ key }));

      const retry = opened.createRequest({ key });

      assert.deepEqual(await opened.guard.claim(retry), {
        statusCode,
        body: sections === null
          ? null
          : toEnvelopeText(sections, retry.id),
      }, String(statusCode));
    }));
  });

  test('lets the retry run after an answer that asks it to come back or failed: 401, 429, a redirect and a 5xx', async () => {
    await Promise.all([401, 429, 302, 500, 502, 503].map(async (statusCode) => {
      const opened = openGuard();

      await answerFirst(opened, statusCode, { code: ERROR_CODE.SERVER_ERROR, message: 'Server error' });

      const retry = opened.createRequest();

      assert.equal(await opened.guard.claim(retry), null, String(statusCode));
      assert.equal(retry[IDEMPOTENCY_CLAIM].isSettled, false, String(statusCode));
    }));
  });

  test('tells a key of another request by its method, route, params, query and body, while the first runs and once it has answered', async () => {
    const others = [
      { method: 'PATCH' },
      { url: `${ROUTE_URL}/:id/copy` },
      { params: { id: uuidv7() } },
      { query: { tag: ['a'] } },
      { body: { name: 'Bohdan' } },
      { body: { name: 'Anna', note: null } },
    ];
    const opened = openGuard();
    const first = opened.createRequest();

    assert.equal(await opened.guard.claim(first), null);
    await Promise.all(others.map(async (other) => assertAppError(await rejectionOf(opened.guard.claim(opened.createRequest(other))), REUSED)));
    opened.guard.settle(first, 201, toEnvelopeText({ data: null }, first.id));
    await Promise.all(others.map(async (other) => {
      const error = await rejectionOf(opened.guard.claim(opened.createRequest(other)));

      assertAppError(error, REUSED);
      assert.deepEqual(error.cause, { firstRequestId: first.id });
    }));
  });

  test('takes the same request for a retry whatever the order of its keys, and keeps the keys of two users apart', async () => {
    const opened = openGuard();
    const first = opened.createRequest({ body: { name: 'Anna', slug: 'staff' }, query: { a: '1', b: '2' } });

    assert.equal(await opened.guard.claim(first), null);
    assertAppError(await rejectionOf(opened.guard.claim(opened.createRequest({ body: { slug: 'staff', name: 'Anna' }, query: { b: '2', a: '1' } }))), IN_PROGRESS);
    assert.equal(await opened.guard.claim(opened.createRequest({ userId: uuidv7() })), null);
  });

  test('does not keep what is no envelope or is larger than answerMaxBytes: it warns and lets the retry run', async () => {
    const payloads = [
      'plain text',
      '{"isDone":true}',
      Buffer.from(toEnvelopeText({ data: null }, uuidv7())),
      toEnvelopeText({ data: { text: 'x'.repeat(SECTION.answerMaxBytes) } }, uuidv7()),
      toEnvelopeText({ data: { text: MULTIBYTE_LETTER.repeat(MULTIBYTE_COUNT) } }, uuidv7()),
    ];

    await Promise.all(payloads.map(async (payload, index) => {
      const opened = openGuard();
      const first = opened.createRequest();

      await opened.guard.claim(first);
      opened.guard.settle(first, 200, payload);

      assert.equal(await opened.guard.claim(opened.createRequest()), null, String(index));
      assert.deepEqual(findLogLines(opened.sink, UNKEPT_MESSAGE).map((line) => [line.level, line.idempotency]), [
        [LOG_LEVEL.WARN, { route: `POST ${ROUTE_URL}`, statusCode: 200 }],
      ], String(index));
    }));
  });

  test('settles a claim once: a second answer of the request, and a release after the answer, change nothing', async () => {
    const opened = openGuard();
    const first = await answerFirst(opened, 201, { data: { id: 1 } });
    const retry = opened.createRequest();

    assert.equal(opened.guard.settle(first, 500, toEnvelopeText({ code: ERROR_CODE.SERVER_ERROR }, first.id)), false);
    assert.equal(opened.guard.release(first), false);
    assert.deepEqual(await opened.guard.claim(retry), { statusCode: 201, body: toEnvelopeText({ data: { id: 1 } }, retry.id) });
  });

  test('releases a claim no answer settled, as onResponse does for an answer that went past onSend, and warns that it was not kept', async () => {
    const { guard, sink, createRequest } = openGuard();
    const first = createRequest();

    await guard.claim(first);

    assert.equal(guard.release(first), true);
    assert.equal(guard.release(first), false);
    assert.equal(await guard.claim(createRequest()), null);
    assert.deepEqual(findLogLines(sink, PAST_SEND_MESSAGE).map((line) => [line.level, line.idempotency]), [[LOG_LEVEL.WARN, { route: `POST ${ROUTE_URL}` }]]);
  });

  test('holds a key no longer than its lease, and keeps an answer no longer than its ttl', async () => {
    const opened = openGuard({ lease: SHORT, ttl: SHORT });

    await opened.guard.claim(opened.createRequest());
    await sleep(PAST_SHORT_MS);

    const second = opened.createRequest();

    assert.equal(await opened.guard.claim(second), null);
    opened.guard.settle(second, 201, toEnvelopeText({ data: null }, second.id));
    await sleep(PAST_SHORT_MS);
    assert.equal(await opened.guard.claim(opened.createRequest()), null);
  });

  test('holds at most memoryMaxEntries keys in memory: the one read longest ago goes first', async () => {
    const { guard, createRequest } = openGuard({ memoryMaxEntries: 2 });
    const keys = ['first-key', 'second-key', 'third-key'];

    await mapSeries(keys, (key) => guard.claim(createRequest({ key })));

    assert.equal(await guard.claim(createRequest({ key: 'first-key' })), null);
    assertAppError(await rejectionOf(guard.claim(createRequest({ key: 'third-key' }))), IN_PROGRESS);
  });
});
