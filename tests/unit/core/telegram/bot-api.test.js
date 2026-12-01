import { createContext, runInContext } from '#core/context/index.js';
import { findUpstreamError } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  BOT_API_REFUSAL,
  callBotApi,
  deriveWebhookSecret,
  isBotApiSuccess,
  readBotApiRefusal,
  TELEGRAM_MAX_LENGTH,
} from '#core/telegram/bot-api.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { assertTypeError } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  refuseBotApiCall,
  TELEGRAM_BOT_ENV,
  toBotApiPath,
} from '#root/tests/helper/telegram.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const BOT_TOKEN = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN;
const SERVICE = 'telegram-test';
const MASK = '***';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const UPSTREAM_REQUEST_MESSAGE = 'Upstream request';
const UPSTREAM_FAILED_MESSAGE = 'Upstream request failed';

const SHORT_TIMEOUT = '0.3s';
const SHORT_TIMEOUT_MS = 300;
const TIMER_TOLERANCE_MS = 50;
const HANG_CEILING_MS = 5000;

const BODY = Object.freeze({ chat_id: '424242', text: '<b>Hello</b>', parse_mode: 'HTML' });

const SIGNATURE_MESSAGE = 'callBotApi(method, { apiUrl, botToken, body, service, timeout }) requires the name of a method, the address of the Bot API, the token of the bot and a plain object for the body';

// The token of the example of the documentation of the Bot API, and the secret of its webhook, worked out apart from the
// code under test: base64url of HMAC-SHA256 with the token for the key over "telegram-webhook".
const DOCUMENTED_TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
const DOCUMENTED_SECRET = 'Qr_iJVEzebHbQIkYw4SgtPnSToOuNecxKEUaYoneK1I';
const TEST_BOT_SECRET = 'JKpFgiMoxraTwB9Z3fqKMJjT7wSg46QnGJ71jXsh0aA';

// What setWebhook takes for its secret_token.
const WEBHOOK_SECRET_REGEXP = /^[A-Za-z0-9_-]{1,256}$/;

async function openBotApi(t, { respond, address } = {}) {
  const receiver = await createBotApiReceiver(t, respond);
  const config = createTestConfig();
  const sink = createLogSink();
  const context = createContext({ config, log: createLogger({ level: 'debug', stream: sink.stream }) });

  function call(method = BOT_API_METHOD.SEND_MESSAGE, options = {}) {
    return runInContext(context, () => callBotApi(method, {
      apiUrl: address ?? receiver.url,
      botToken: BOT_TOKEN,
      body: BODY,
      service: SERVICE,
      timeout: SHORT_TIMEOUT,
      ...options,
    }));
  }

  return {
    receiver,
    sink,
    call,
    context,
  };
}

function readLogText(sink) {
  return JSON.stringify(sink.lines);
}

describe('TELEGRAM_MAX_LENGTH', () => {
  test('is 4096 characters, what sendMessage of the Bot API takes once the markup is parsed', () => {
    assert.equal(TELEGRAM_MAX_LENGTH, 4096);
  });
});

describe('callBotApi(): the call', () => {
  test('posts the body as JSON to /bot<token>/<method> of the address it is given, and resolves with the status and the answer as an object', async (t) => {
    const { receiver, call } = await openBotApi(t);
    const result = await call();
    const [request] = receiver.requests;

    assert.equal(receiver.requests.length, 1);
    assert.equal(request.method, 'POST');
    assert.equal(request.path, toBotApiPath(BOT_API_METHOD.SEND_MESSAGE));
    assert.equal(request.headers['content-type'], JSON_CONTENT_TYPE);
    assert.deepEqual(request.body, BODY);
    assert.equal(result.status, 200);
    assert.equal(result.answer.ok, true);
    assert.equal(result.answer.result.text, BODY.text);
  });

  test('calls any method of the Bot API by its name, and posts an empty object when no body is given', async (t) => {
    const { receiver, call } = await openBotApi(t);
    const result = await call(BOT_API_METHOD.SET_WEBHOOK, { body: undefined });
    const [request] = receiver.requests;

    assert.equal(request.path, toBotApiPath(BOT_API_METHOD.SET_WEBHOOK));
    assert.deepEqual(request.body, {});
    assert.deepEqual(result, { status: 200, answer: { ok: true, result: true, description: 'Webhook was set' } });
  });

  test('resolves a refusal with its status and its answer: telling it apart is the caller\'s', async (t) => {
    const { call } = await openBotApi(t, { respond: () => BOT_API_REFUSALS.BLOCKED });

    assert.deepEqual(await call(), { status: 403, answer: BOT_API_REFUSALS.BLOCKED.body });
  });

  test('resolves an answer that is no JSON object with null for it', async (t) => {
    const answers = [{ status: 200 }, { status: 502, body: '<html>Bad Gateway</html>' }, { status: 200, body: [1, 2] }, { status: 200, body: 'ok' }];
    const { call } = await openBotApi(t, { respond: () => answers.shift() });
    const results = [await call(), await call(), await call(), await call()];

    assert.deepEqual(results, [
      { status: 200, answer: null },
      { status: 502, answer: null },
      { status: 200, answer: null },
      { status: 200, answer: null },
    ]);
  });

  test('names the service it is given in the log line of the call', async (t) => {
    const { sink, call } = await openBotApi(t);

    await call();

    const [line] = findLogLines(sink, UPSTREAM_REQUEST_MESSAGE);

    assert.equal(line.upstream.service, SERVICE);
    assert.equal(line.upstream.method, 'POST');
    assert.equal(line.upstream.status, 200);
  });
});

describe('callBotApi(): the token', () => {
  test('rides in the path and is named in no log line and no result: the logged address says bot***', async (t) => {
    const delivered = await openBotApi(t);
    const refused = await openBotApi(t, { respond: () => BOT_API_REFUSALS.UNAUTHORIZED });
    const results = [await delivered.call(), await refused.call()];

    [delivered, refused].forEach(({ receiver, sink }) => {
      const [line] = findLogLines(sink, UPSTREAM_REQUEST_MESSAGE);

      assert.equal(receiver.requests[0].path.includes(BOT_TOKEN), true);
      assert.equal(line.upstream.url, `${receiver.url}/bot${MASK}/${BOT_API_METHOD.SEND_MESSAGE}`);
      assert.equal(readLogText(sink).includes(BOT_TOKEN), false);
      assert.equal(readLogText(sink).includes(encodeURIComponent(BOT_TOKEN)), false);
    });
    assert.equal(JSON.stringify(results).includes(BOT_TOKEN), false);
  });

  test('is named in no log line and no error of a call that never got an answer', async (t) => {
    const { receiver, sink, call } = await openBotApi(t, { respond: () => ({ isHanging: true }) });
    const error = await rejectionOf(call());
    const [line] = findLogLines(sink, UPSTREAM_FAILED_MESSAGE);

    assert.equal(line.upstream.url, `${receiver.url}/bot${MASK}/${BOT_API_METHOD.SEND_MESSAGE}`);
    assert.equal(readLogText(sink).includes(BOT_TOKEN), false);
    assert.equal(JSON.stringify(findUpstreamError(error)).includes(BOT_TOKEN), false);
    assert.equal(error.message.includes(BOT_TOKEN), false);
  });
});

describe('callBotApi(): a failure of the way there', () => {
  test('rejects a Bot API that never answers once the timeout has passed, with the failure of the call for its cause', async (t) => {
    const { receiver, call } = await openBotApi(t, { respond: () => ({ isHanging: true }) });
    const { result: error, durationMs } = await timeIt(() => rejectionOf(call()));

    assert.equal(receiver.requests.length, 1);
    assert.equal(findUpstreamError(error)?.reason, UPSTREAM_FAILURE.TIMEOUT);
    assert.equal(findUpstreamError(error).service, SERVICE);
    assert.ok(durationMs >= SHORT_TIMEOUT_MS - TIMER_TOLERANCE_MS, `${durationMs} ms`);
    assert.ok(durationMs < HANG_CEILING_MS, `${durationMs} ms`);
  });

  test('rejects a Bot API on a port nothing listens on, with the code of the socket', async (t) => {
    const { call } = await openBotApi(t, { address: `http://127.0.0.1:${await getFreePort()}` });
    const error = await rejectionOf(call());

    assert.deepEqual([findUpstreamError(error)?.reason, findUpstreamError(error)?.code], [UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED']);
  });

  test('rejects an address that is no URL as a failure of the way there, before any request', async (t) => {
    const { receiver, call } = await openBotApi(t, { address: 'not an address' });
    const error = await rejectionOf(call());

    assert.equal(findUpstreamError(error)?.reason, UPSTREAM_FAILURE.INVALID_URL);
    assert.deepEqual(receiver.requests, []);
  });
});

describe('callBotApi(): what it refuses', () => {
  test('throws a TypeError before any request for a method that is no name of letters, which would change the path', async (t) => {
    const { receiver, call } = await openBotApi(t);
    const methods = ['', 'send/Message', '../getMe', 'sendMessage?x=1', 'send Message', 'getMe#', null, 42, ['sendMessage']];

    await Promise.all(methods.map((method) => assert.rejects(call(method), (error) => assertTypeError(error, SIGNATURE_MESSAGE), String(method))));
    assert.deepEqual(receiver.requests, []);
  });

  test('throws a TypeError before any request without the address, the token or a plain object for the body', async (t) => {
    const { receiver, call } = await openBotApi(t);
    const options = [
      { apiUrl: '' },
      { apiUrl: null },
      { botToken: '' },
      { botToken: null },
      { botToken: 42 },
      { body: null },
      { body: [] },
      { body: 'text' },
    ];

    await Promise.all(options.map((option) => assert.rejects(call(BOT_API_METHOD.SEND_MESSAGE, option), (error) => assertTypeError(error, SIGNATURE_MESSAGE), JSON.stringify(option))));
    assert.deepEqual(receiver.requests, []);
  });

  test('takes no options at all as a call without them', async (t) => {
    const { context } = await openBotApi(t);

    await assert.rejects(runInContext(context, () => callBotApi(BOT_API_METHOD.SEND_MESSAGE)), (error) => assertTypeError(error, SIGNATURE_MESSAGE));
  });

  test('requires the name of the service, as every upstream call does', async (t) => {
    const { receiver, call } = await openBotApi(t);

    await assert.rejects(call(BOT_API_METHOD.SEND_MESSAGE, { service: undefined }), TypeError);
    assert.deepEqual(receiver.requests, []);
  });
});

describe('isBotApiSuccess()', () => {
  test('takes a 200 whose answer says "ok": true, and nothing else', () => {
    assert.equal(isBotApiSuccess(200, { ok: true, result: { message_id: 1 } }), true);
    assert.equal(isBotApiSuccess(200, { ok: true }), true);

    [
      [200, { ok: false }],
      [200, { ok: 'true' }],
      [200, {}],
      [200, null],
      [200, undefined],
      [201, { ok: true }],
      [400, { ok: true }],
      ['200', { ok: true }],
    ].forEach(([status, answer]) => assert.equal(isBotApiSuccess(status, answer), false, JSON.stringify([status, answer])));
  });
});

describe('readBotApiRefusal()', () => {
  const { body: blocked } = BOT_API_REFUSALS.BLOCKED;
  const CASES = [
    ['a 401: a token revoked', 401, BOT_API_REFUSALS.UNAUTHORIZED.body, BOT_API_REFUSAL.TOKEN],
    ['a 404: a token that is no token', 404, refuseBotApiCall(404, 'Not Found').body, BOT_API_REFUSAL.TOKEN],
    ['a 401 without an answer', 401, null, BOT_API_REFUSAL.TOKEN],
    ['a 429', 429, BOT_API_REFUSALS.RATE_LIMITED.body, BOT_API_REFUSAL.RATE_LIMITED],
    ['a 429 without an answer', 429, null, BOT_API_REFUSAL.RATE_LIMITED],
    ['a 400 with the new id of a group upgraded to a supergroup', 400, refuseBotApiCall(400, 'Bad Request: an answer of a new kind', { migrate_to_chat_id: -1005550001234 }).body, BOT_API_REFUSAL.MIGRATED],
    ['a 400 that tells of an upgrade to a supergroup', 400, refuseBotApiCall(400, 'Bad Request: group chat was upgraded to a supergroup chat').body, BOT_API_REFUSAL.MIGRATED],
    ['a 403: the user blocked the bot', 403, blocked, BOT_API_REFUSAL.BLOCKED],
    ['a 403: the user deleted the account', 403, BOT_API_REFUSALS.DEACTIVATED.body, BOT_API_REFUSAL.BLOCKED],
    ['a 403 of a blocked bot in another case', 403, { ...blocked, description: 'Forbidden: Bot was blocked by the User' }, BOT_API_REFUSAL.BLOCKED],
    ['a 403: the user never started the bot', 403, BOT_API_REFUSALS.NOT_STARTED.body, BOT_API_REFUSAL.CHAT],
    ['a 403: the bot was kicked from the group', 403, refuseBotApiCall(403, 'Forbidden: bot was kicked from the supergroup chat').body, BOT_API_REFUSAL.CHAT],
    ['a 403 without an answer', 403, null, BOT_API_REFUSAL.CHAT],
    ['a 400 "chat not found"', 400, BOT_API_REFUSALS.CHAT_NOT_FOUND.body, BOT_API_REFUSAL.CHAT],
    ['a 400 "user not found"', 400, refuseBotApiCall(400, 'Bad Request: user not found').body, BOT_API_REFUSAL.CHAT],
    ['a 400 "PEER_ID_INVALID"', 400, refuseBotApiCall(400, 'Bad Request: PEER_ID_INVALID').body, BOT_API_REFUSAL.CHAT],
    ['a 400 "chat_id is empty"', 400, refuseBotApiCall(400, 'Bad Request: chat_id is empty').body, BOT_API_REFUSAL.CHAT],
    ['a 400 "not enough rights"', 400, refuseBotApiCall(400, 'Bad Request: not enough rights to send text messages to the chat').body, BOT_API_REFUSAL.CHAT],
    ['a 400 "have no rights"', 400, refuseBotApiCall(400, 'Bad Request: have no rights to send a message').body, BOT_API_REFUSAL.CHAT],
    ['a 400 "can\'t parse entities"', 400, BOT_API_REFUSALS.UNPARSABLE.body, BOT_API_REFUSAL.TEXT],
    ['a 400 "message is too long"', 400, refuseBotApiCall(400, 'Bad Request: message is too long').body, BOT_API_REFUSAL.TEXT],
    ['a 400 "message text is empty"', 400, refuseBotApiCall(400, 'Bad Request: message text is empty').body, BOT_API_REFUSAL.TEXT],
    ['a 400 "text must be non-empty"', 400, refuseBotApiCall(400, 'Bad Request: text must be non-empty').body, BOT_API_REFUSAL.TEXT],
    ['a 400 "must be encoded in UTF-8"', 400, refuseBotApiCall(400, 'Bad Request: strings must be encoded in UTF-8').body, BOT_API_REFUSAL.TEXT],
    ['a 400 of a new kind', 400, refuseBotApiCall(400, 'Bad Request: wrong parameter action in request').body, BOT_API_REFUSAL.FAILED],
    ['a 400 without an answer', 400, null, BOT_API_REFUSAL.FAILED],
    ['a 400 whose description is no text', 400, { ok: false, error_code: 400, description: { text: 'chat not found' } }, BOT_API_REFUSAL.FAILED],
    ['a 403 whose description is no text', 403, { ok: false, error_code: 403, description: ['bot was blocked by the user'] }, BOT_API_REFUSAL.CHAT],
    ['a 400 of a blocked bot, which Telegram answers with a 403 alone', 400, { ...blocked, error_code: 400 }, BOT_API_REFUSAL.FAILED],
    ['a 500', 500, refuseBotApiCall(500, 'Internal Server Error').body, BOT_API_REFUSAL.FAILED],
    ['a 502 of a proxy', 502, null, BOT_API_REFUSAL.FAILED],
    ['a 200 with "ok": false', 200, { ok: false, error_code: 400, description: 'Bad Request: chat not found' }, BOT_API_REFUSAL.FAILED],
    ['a 200 that is no JSON', 200, null, BOT_API_REFUSAL.FAILED],
  ];

  CASES.forEach(([what, status, answer, refusal]) => {
    test(`reads ${what} as "${refusal}"`, () => {
      assert.equal(readBotApiRefusal(status, answer), refusal);
    });
  });

  test('gives one of BOT_API_REFUSAL, a frozen list of what a refusal is about', () => {
    assert.equal(Object.isFrozen(BOT_API_REFUSAL), true);
    assert.deepEqual(Object.values(BOT_API_REFUSAL), ['token', 'rate-limited', 'migrated', 'blocked', 'chat', 'text', 'failed']);
    CASES.forEach(([what, status, answer]) => assert.equal(Object.values(BOT_API_REFUSAL).includes(readBotApiRefusal(status, answer)), true, what));
  });
});

describe('deriveWebhookSecret()', () => {
  test('gives base64url of HMAC-SHA256 of "telegram-webhook" with the token for the key: the vector worked out apart', () => {
    assert.equal(deriveWebhookSecret(DOCUMENTED_TOKEN), DOCUMENTED_SECRET);
    assert.equal(deriveWebhookSecret(BOT_TOKEN), TEST_BOT_SECRET);
  });

  test('gives what setWebhook takes for its secret_token: 43 characters of A-Z, a-z, 0-9, "_" and "-"', () => {
    [DOCUMENTED_TOKEN, BOT_TOKEN, '1:a'].forEach((token) => {
      const secret = deriveWebhookSecret(token);

      assert.match(secret, WEBHOOK_SECRET_REGEXP, token);
      assert.equal(secret.length, 43, token);
    });
  });

  test('gives the same secret for the same token and another one for another token, and names no part of the token', () => {
    assert.equal(deriveWebhookSecret(BOT_TOKEN), deriveWebhookSecret(BOT_TOKEN));
    assert.notEqual(deriveWebhookSecret(BOT_TOKEN), deriveWebhookSecret(DOCUMENTED_TOKEN));
    assert.equal(deriveWebhookSecret(BOT_TOKEN).includes(BOT_TOKEN.split(':')[1]), false);
  });

  test('refuses anything but the token of a bot', () => {
    ['', null, undefined, 42, {}, ['token']].forEach((token) => {
      assert.throws(() => deriveWebhookSecret(token), (error) => assertTypeError(error, 'deriveWebhookSecret(botToken) requires the token of the bot'), String(token));
    });
  });
});
