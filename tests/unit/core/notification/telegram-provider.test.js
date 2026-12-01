import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  BOT_API_MESSAGE_ID,
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
  refuseBotApiCall,
  TELEGRAM_BOT_ENV,
  toBotApiPath,
} from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { TELEGRAM } = NOTIFICATION_PROVIDER;
const BOT_TOKEN = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN;
const MASK = '***';

// A private chat: its id is the id of its user, up to 52 bits.
const CHAT_ID = '5550001234';
const TEXT = '<b>New sign-in method linked</b>\n\nGoogle was linked to your account.';
const MESSAGE = Object.freeze({ text: TEXT });

const UPSTREAM_REQUEST_MESSAGE = 'Upstream request';
const UPSTREAM_FAILED_MESSAGE = 'Upstream request failed';

const SHORT_TIMEOUT = '0.3s';
const SHORT_TIMEOUT_MS = 300;
const TIMER_TOLERANCE_MS = 50;
const HANG_CEILING_MS = 5000;

// A refusal that quotes the text it refused, as "can't parse entities" does: neither may leave the provider.
const QUOTING_REFUSAL = refuseBotApiCall(400, `Bad Request: can't parse entities: Can't find end tag corresponding to start tag "b" in "${TEXT}"`);

async function openTelegram(t, { respond, settings: overrides = {}, channelTimeout = SHORT_TIMEOUT } = {}) {
  const receiver = await createBotApiReceiver(t, respond);
  const config = createTestConfig({ notification: { telegram: readTelegramSection(receiver), channelTimeout } });
  const settings = { ...config.notification.telegram.providers.telegram, ...overrides };
  const sink = createLogSink();
  const context = createContext({ config, log: createLogger({ level: 'debug', stream: sink.stream }) });

  function send(recipient = CHAT_ID, message = MESSAGE) {
    return runInContext(context, () => telegramProvider.send(message, recipient, {
      settings,
      config,
      notificationId: uuidv7(),
      expiresAt: null,
    }));
  }

  return { receiver, sink, send };
}

async function refusalOf(t, answer) {
  const { send } = await openTelegram(t, { respond: () => answer });

  return rejectionOf(send());
}

function wayFailureOf(reason, code) {
  return toUpstreamAppError(new UpstreamError(reason, { service: 'telegram-bot', code }));
}

function readLogText(sink) {
  return JSON.stringify(sink.lines);
}

describe('telegramProvider', () => {
  test('is the provider of the telegram channel: any chat, one call a send, no webhook of reports', () => {
    assert.equal(telegramProvider.id, TELEGRAM);
    assert.equal(telegramProvider.channel, NOTIFICATION_CHANNEL.TELEGRAM);
    assert.equal(telegramProvider.callingCodes, null);
    assert.equal(telegramProvider.maxCalls, 1);
    assert.equal(telegramProvider.webhook, undefined);
    assert.equal(Object.isFrozen(telegramProvider), true);
  });
});

describe('telegramProvider.send(): the request', () => {
  test('posts sendMessage to the bot of its settings: the chat, the text as HTML and no preview of a link, and takes the id Telegram gave the message as text', async (t) => {
    const { receiver, send } = await openTelegram(t);
    const sent = await send();
    const [request] = receiver.requests;

    assert.deepEqual(sent, { providerMessageId: String(BOT_API_MESSAGE_ID) });
    assert.equal(receiver.requests.length, 1);
    assert.equal(request.method, 'POST');
    assert.equal(request.path, toBotApiPath(BOT_API_METHOD.SEND_MESSAGE));
    assert.deepEqual(request.body, {
      chat_id: CHAT_ID,
      text: TEXT,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  });

  test('gives null for the id of the message of an answer without one Telegram could give', async (t) => {
    const answers = [
      { status: 200, body: { ok: true, result: {} } },
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true, result: { message_id: '17' } } },
      { status: 200, body: { ok: true, result: { message_id: 0 } } },
    ];
    const { send } = await openTelegram(t, { respond: () => answers.shift() });
    const sent = await mapSeries([1, 2, 3, 4], () => send());

    assert.deepEqual(sent, [1, 2, 3, 4].map(() => ({ providerMessageId: null })));
  });

  test('waits config.notification.channelTimeout at most for the answer: one that never comes is a deadline, after which the message may have gone', async (t) => {
    const { send } = await openTelegram(t, { respond: () => ({ isHanging: true }) });
    const { result: error, durationMs } = await timeIt(() => rejectionOf(send()));

    assert.deepEqual(telegramProvider.classify(error), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' });
    assert.ok(durationMs >= SHORT_TIMEOUT_MS - TIMER_TOLERANCE_MS, `${durationMs} ms`);
    assert.ok(durationMs < HANG_CEILING_MS, `${durationMs} ms`);
  });

  test('names the token in no log line, no result and no error, whatever the answer: the logged address says bot***', async (t) => {
    const delivered = await openTelegram(t);
    const refused = await openTelegram(t, { respond: () => BOT_API_REFUSALS.UNAUTHORIZED });
    const hanging = await openTelegram(t, { respond: () => ({ isHanging: true }) });
    const results = [await delivered.send(), await rejectionOf(refused.send()), await rejectionOf(hanging.send())];

    [[delivered, UPSTREAM_REQUEST_MESSAGE], [refused, UPSTREAM_REQUEST_MESSAGE], [hanging, UPSTREAM_FAILED_MESSAGE]].forEach(([{ receiver, sink }, message]) => {
      const [line] = findLogLines(sink, message);

      assert.equal(line.upstream.url, `${receiver.url}/bot${MASK}/${BOT_API_METHOD.SEND_MESSAGE}`);
      assert.equal(line.upstream.service, 'telegram-bot');
      assert.equal(readLogText(sink).includes(BOT_TOKEN), false);
    });
    results.slice(1).forEach((error) => {
      assert.equal(JSON.stringify([serializeError(error), error.message]).includes(BOT_TOKEN), false);
    });
    assert.equal(JSON.stringify(results[0]).includes(BOT_TOKEN), false);
  });
});

describe('telegramProvider.send(): a refusal', () => {
  test('rejects with a ProviderRefusal that names the provider, the status and the error_code of the answer, and what the refusal is about, never its description', async (t) => {
    const error = await refusalOf(t, BOT_API_REFUSALS.BLOCKED);
    const written = JSON.stringify([serializeError(error), error.message]);

    assert.equal(error instanceof ProviderRefusal, true);
    assert.equal(error.message, 'telegram refused the message: HTTP 403, code 403');
    assert.deepEqual([error.provider, error.status, error.providerCode, error.isTokenCall, error.botApiRefusal], [TELEGRAM, 403, 403, false, 'blocked']);
    assert.equal(written.includes(BOT_API_REFUSALS.BLOCKED.body.description), false);
  });

  test('keeps the text out of the error even when the description quotes it', async (t) => {
    const error = await refusalOf(t, QUOTING_REFUSAL);
    const written = JSON.stringify([serializeError(error), error.message]);

    assert.equal(error.botApiRefusal, 'text');
    assert.equal(written.includes('New sign-in method linked'), false);
    assert.equal(written.includes("can't parse entities"), false);
  });

  test('rejects an answer that is no JSON with no code, and a 200 without "ok": true as a refusal', async (t) => {
    const unavailable = await refusalOf(t, { status: 502, body: '<html>Bad Gateway</html>' });
    const notOk = await refusalOf(t, { status: 200, body: { ok: false, error_code: 400, description: 'Bad Request: of a new kind' } });
    const empty = await refusalOf(t, { status: 200 });

    assert.deepEqual([unavailable.message, unavailable.providerCode], ['telegram refused the message: HTTP 502', null]);
    assert.deepEqual([notOk.message, notOk.providerCode], ['telegram refused the message: HTTP 200, code 400', 400]);
    assert.deepEqual([empty.message, empty.providerCode], ['telegram refused the message: HTTP 200', null]);
    [unavailable, notOk, empty].forEach((error) => assert.equal(error instanceof ProviderRefusal, true));
  });

  test('rejects a connection nothing takes with the failure of the way there, which classify() reads as surely unsent', async (t) => {
    const { send } = await openTelegram(t, { settings: { apiUrl: `http://127.0.0.1:${await getFreePort()}` } });
    const error = await rejectionOf(send());

    assert.deepEqual(telegramProvider.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unreached' });
  });
});

describe('telegramProvider.classify(): what the Bot API answered', () => {
  const CASES = [
    ['a user who blocked the bot', BOT_API_REFUSALS.BLOCKED, CHANNEL_FAILURE.PERMANENT, 'blocked'],
    ['a user who deleted the account', BOT_API_REFUSALS.DEACTIVATED, CHANNEL_FAILURE.PERMANENT, 'blocked'],
    ['a token revoked', BOT_API_REFUSALS.UNAUTHORIZED, CHANNEL_FAILURE.REFUSED, 'auth'],
    ['a token that is no token', refuseBotApiCall(404, 'Not Found'), CHANNEL_FAILURE.REFUSED, 'auth'],
    ['a chat the bot does not know: one of another bot', BOT_API_REFUSALS.CHAT_NOT_FOUND, CHANNEL_FAILURE.REFUSED, 'chat'],
    ['a user who never started this bot', BOT_API_REFUSALS.NOT_STARTED, CHANNEL_FAILURE.REFUSED, 'chat'],
    ['a chat that is a group the bot left', refuseBotApiCall(403, 'Forbidden: bot was kicked from the group chat'), CHANNEL_FAILURE.REFUSED, 'chat'],
    ['a chat that became a supergroup', refuseBotApiCall(400, 'Bad Request: group chat was upgraded to a supergroup chat', { migrate_to_chat_id: -1005550001234 }), CHANNEL_FAILURE.REFUSED, 'chat'],
    ['a text it cannot parse', BOT_API_REFUSALS.UNPARSABLE, CHANNEL_FAILURE.REFUSED, 'text'],
    ['a text too long', refuseBotApiCall(400, 'Bad Request: message is too long'), CHANNEL_FAILURE.REFUSED, 'text'],
    ['a 400 of a new kind', refuseBotApiCall(400, 'Bad Request: wrong parameter action in request'), CHANNEL_FAILURE.REFUSED, 'code-400'],
    ['a 200 with "ok": false', { status: 200, body: { ok: false, error_code: 400, description: 'Bad Request: of a new kind' } }, CHANNEL_FAILURE.REFUSED, 'code-400'],
    ['a 200 that is no JSON', { status: 200, body: 'ok' }, CHANNEL_FAILURE.REFUSED, 'code-200'],
    ['a limit of the Bot API', BOT_API_REFUSALS.RATE_LIMITED, CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a 429 without an answer', { status: 429 }, CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a fault of the server', refuseBotApiCall(500, 'Internal Server Error'), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a proxy that could not reach it', BOT_API_REFUSALS.UNAVAILABLE, CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
  ];

  CASES.forEach(([what, answer, kind, reason]) => {
    test(`"${kind}" with "${reason}" for ${what}`, async (t) => {
      assert.deepEqual(telegramProvider.classify(await refusalOf(t, answer)), { kind, reason });
    });
  });
});

describe('telegramProvider.classify(): the way there', () => {
  const CASES = [
    ['a refused connection', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a name that is not found', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ENOTFOUND'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a certificate the app does not trust', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'CERT_HAS_EXPIRED'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['https to a port that speaks plain http', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ERR_SSL_WRONG_VERSION_NUMBER'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['a deadline', wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.UNKNOWN, 'timeout'],
    ['a connection reset', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['an address that is no URL', wayFailureOf(UPSTREAM_FAILURE.INVALID_URL), CHANNEL_FAILURE.REFUSED, 'address'],
    ['an error of no call', new TypeError('Unexpected'), CHANNEL_FAILURE.TEMPORARY, null],
    ['a refusal built without what it is about', new ProviderRefusal({ provider: TELEGRAM, status: 403, providerCode: 403 }), CHANNEL_FAILURE.REFUSED, 'code-403'],
  ];

  CASES.forEach(([what, error, kind, reason]) => {
    test(`"${kind}" for ${what}`, () => {
      assert.deepEqual(telegramProvider.classify(error), { kind, reason });
    });
  });
});
