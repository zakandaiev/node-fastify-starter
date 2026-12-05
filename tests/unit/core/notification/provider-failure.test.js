import { createContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { fetchUpstream, toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE, TLS_FAILURE_CODES } from '#core/notification/channels/failure.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  hasErrorDetail,
  isRefusalByServer,
  PROVIDER_FAILURE_REASON,
  ProviderRefusal,
  readErrorDetailCode,
  readProviderAnswer,
  readProviderCode,
  toCodeReason,
} from '#core/notification/providers/failure.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createUntrustedServer } from '#root/tests/helper/tls.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { describe, test } from 'node:test';

const { KYIVSTAR, TWILIO } = NOTIFICATION_PROVIDER;

const SERVICE = 'sms-test';
const LOOPBACK = '127.0.0.1';
const PHONE = '+380671234567';
const CODE_KEY = 'code';
const ANSWER_OPTIONS = Object.freeze({ provider: TWILIO, codeKey: CODE_KEY });

// What fetch() names a socket that never reached the provider, its connect deadline of 10 s among them.
const UNREACHED_CODES = Object.freeze(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const CUT_CODES = Object.freeze(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);

const TEMPORARY = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: null });
const UNREACHED = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: PROVIDER_FAILURE_REASON.UNREACHED });
const TLS_REFUSED = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.TLS });
const INTERRUPTED = Object.freeze({ kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.INTERRUPTED });

const CONFIG = createTestConfig();

const FCM_ERROR = Object.freeze({ type: 'type.googleapis.com/google.firebase.fcm.v1.FcmError', key: 'errorCode' });
const BAD_REQUEST_TYPE = 'type.googleapis.com/google.rpc.BadRequest';
const NAME_MAX_LENGTH = 64;

// An error of a Google API as AIP-193 writes it, with the details given.
function googleErrorOf(details) {
  return {
    error: {
      code: 400,
      message: 'The registration token is not a valid FCM registration token',
      status: 'INVALID_ARGUMENT',
      details,
    },
  };
}

function refusalOf(status, providerCode = null) {
  return new ProviderRefusal({ provider: TWILIO, status, providerCode });
}

function wayFailureOf(reason, code) {
  return toUpstreamAppError(new UpstreamError(reason, { service: SERVICE, code }));
}

function answerOf(status, body) {
  return { status, text: JSON.stringify(body) };
}

function readAnswer(answer) {
  return readProviderAnswer(answer, ANSWER_OPTIONS);
}

function post(url) {
  const context = createContext({ config: CONFIG, log: createLogger(CONFIG.logger) });

  return runInContext(context, () => fetchUpstream(url, {
    service: SERVICE,
    method: 'POST',
    body: 'To=%2B380671234567',
    timeout: CONFIG.notification.channelTimeout,
  }));
}

async function listen(t, server) {
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  t.after(() => server.close());

  return server.address().port;
}

// Takes each connection and never says a word: a client that opens TLS waits for a handshake that never comes.
async function createSilentServer(t) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
  });

  t.after(() => sockets.forEach((socket) => socket.destroy()));

  return `https://${LOOPBACK}:${await listen(t, server)}`;
}

describe('PROVIDER_FAILURE_REASON', () => {
  test('names the reasons a provider gives its failures, frozen, each once and in kebab case', () => {
    assert.equal(Object.isFrozen(PROVIDER_FAILURE_REASON), true);
    assert.deepEqual(PROVIDER_FAILURE_REASON, {
      AUTH: 'auth',
      TLS: 'tls',
      RATE_LIMITED: 'rate-limited',
      UNAVAILABLE: 'unavailable',
      UNREACHED: 'unreached',
      TIMEOUT: 'timeout',
      INTERRUPTED: 'interrupted',
      ADDRESS: 'address',
      PRIVATE_ADDRESS: 'private-address',
      REDIRECT: 'redirect',
    });
  });
});

describe('ProviderRefusal', () => {
  test('names the provider, the status and the code of the answer in its message, and a refused token request apart from a refused message', () => {
    assert.equal(refusalOf(400, 21211).message, 'twilio refused the message: HTTP 400, code 21211');
    assert.equal(refusalOf(503).message, 'twilio refused the message: HTTP 503');
    assert.equal(new ProviderRefusal({ provider: KYIVSTAR, status: 422, providerCode: 0 }).message, 'kyivstar refused the message: HTTP 422, code 0');
    assert.equal(new ProviderRefusal({ provider: KYIVSTAR, status: 401, isTokenCall: true }).message, 'kyivstar refused the token request: HTTP 401');
  });

  test('is an Error named ProviderRefusal that keeps the provider, the status, the code, null without one, and whether it refused the token call', () => {
    const refusal = refusalOf(400, 21211);
    const tokenRefusal = new ProviderRefusal({ provider: KYIVSTAR, status: 401, isTokenCall: true });

    assert.equal(refusal instanceof Error, true);
    assert.equal(refusal.name, 'ProviderRefusal');
    assert.deepEqual([refusal.provider, refusal.status, refusal.providerCode, refusal.isTokenCall], [TWILIO, 400, 21211, false]);
    assert.deepEqual([tokenRefusal.provider, tokenRefusal.status, tokenRefusal.providerCode, tokenRefusal.isTokenCall], [KYIVSTAR, 401, null, true]);
  });
});

describe('readProviderCode', () => {
  test('reads the code under its key as a number, written as a number or as text', () => {
    assert.equal(readProviderCode({ code: 21211 }, CODE_KEY), 21211);
    assert.equal(readProviderCode({ code: '21211' }, CODE_KEY), 21211);
    assert.equal(readProviderCode({ errorCode: 1002001 }, 'errorCode'), 1002001);
    assert.equal(readProviderCode({ code: 0 }, CODE_KEY), 0);
  });

  test('gives null for a code that is no number, one under another key, and an answer that is no object', () => {
    [{}, { code: null }, { code: '' }, { code: 'none' }, { code: ' 21211' }, { code: '21211a' }, { code: [21211] }, { code: true }, { code: Number.NaN }, { error: 21211 }]
      .forEach((answer) => assert.equal(readProviderCode(answer, CODE_KEY), null, JSON.stringify(answer)));
    [null, undefined, 'code 21211', 21211].forEach((answer) => assert.equal(readProviderCode(answer, CODE_KEY), null, String(answer)));
  });
});

describe('readErrorDetailCode', () => {
  test('reads the code a detail of a type names under its key in the error of a Google API, whatever details come before it', () => {
    const badRequest = { '@type': BAD_REQUEST_TYPE, fieldViolations: [{ field: 'message.data[0].value', description: 'Invalid value' }] };

    assert.equal(readErrorDetailCode(googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 'UNREGISTERED' }]), FCM_ERROR), 'UNREGISTERED');
    assert.equal(readErrorDetailCode(googleErrorOf([badRequest, { '@type': FCM_ERROR.type, errorCode: 'INVALID_ARGUMENT' }]), FCM_ERROR), 'INVALID_ARGUMENT');
    assert.equal(readErrorDetailCode(googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 'A'.repeat(NAME_MAX_LENGTH) }]), FCM_ERROR), 'A'.repeat(NAME_MAX_LENGTH));
  });

  test('gives null without that detail, for a code that is no name of letters, digits and underscores up to 64, which may quote the message, and for an answer of another shape', () => {
    const answers = [
      googleErrorOf([]),
      googleErrorOf([{ '@type': BAD_REQUEST_TYPE, errorCode: 'UNREGISTERED' }]),
      googleErrorOf([{ '@type': FCM_ERROR.type }]),
      googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: '' }]),
      googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 404 }]),
      googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: `token ${PHONE} is not valid` }]),
      googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: '_UNREGISTERED' }]),
      googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 'A'.repeat(NAME_MAX_LENGTH + 1) }]),
      googleErrorOf([null, 'UNREGISTERED', [FCM_ERROR.type]]),
      googleErrorOf({ '@type': FCM_ERROR.type, errorCode: 'UNREGISTERED' }),
      { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' },
      { details: [{ '@type': FCM_ERROR.type, errorCode: 'UNREGISTERED' }] },
      null,
      undefined,
    ];

    answers.forEach((answer, index) => assert.equal(readErrorDetailCode(answer, FCM_ERROR), null, String(index)));
  });
});

describe('hasErrorDetail', () => {
  test('tells whether the error of a Google API holds a detail of a type, whatever it names', () => {
    const badRequest = { '@type': BAD_REQUEST_TYPE, fieldViolations: [] };

    assert.equal(hasErrorDetail(googleErrorOf([badRequest]), BAD_REQUEST_TYPE), true);
    assert.equal(hasErrorDetail(googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 'INVALID_ARGUMENT' }, badRequest]), BAD_REQUEST_TYPE), true);
    assert.equal(hasErrorDetail(googleErrorOf([{ '@type': FCM_ERROR.type }]), FCM_ERROR.type), true);
    [googleErrorOf([{ '@type': FCM_ERROR.type, errorCode: 'INVALID_ARGUMENT' }]), googleErrorOf([]), googleErrorOf(null), { error: 'invalid_grant' }, null].forEach((answer, index) => {
      assert.equal(hasErrorDetail(answer, BAD_REQUEST_TYPE), false, String(index));
    });
  });
});

describe('readProviderAnswer', () => {
  test('gives the JSON object of an answer of 2xx, and null for one whose text is no JSON object', () => {
    assert.deepEqual(readAnswer(answerOf(201, { sid: 'SM1', status: 'queued' })), { sid: 'SM1', status: 'queued' });
    assert.deepEqual(readAnswer(answerOf(200, {})), {});
    [{ status: 204, text: '' }, { status: 200, text: 'OK' }, answerOf(200, [{ sid: 'SM1' }]), answerOf(200, 'SM1'), answerOf(200, null)].forEach((answer) => {
      assert.equal(readAnswer(answer), null, JSON.stringify(answer));
    });
  });

  test('throws a ProviderRefusal for any other status, with the provider, the status and the code the answer names under codeKey, and never its text, which quotes the recipient', () => {
    const body = { code: 21211, message: `The 'To' number ${PHONE} is not a valid phone number.` };

    assert.throws(() => readAnswer(answerOf(400, body)), (refusal) => {
      const written = JSON.stringify([serializeError(refusal), refusal.message]);

      assert.equal(refusal instanceof ProviderRefusal, true);
      assert.deepEqual([refusal.provider, refusal.status, refusal.providerCode, refusal.isTokenCall], [TWILIO, 400, 21211, false]);
      assert.equal(written.includes(PHONE.slice(1)), false);
      assert.equal(written.includes(body.message), false);

      return true;
    });
    [302, 401, 404, 422, 429, 500, 503].forEach((status) => {
      assert.throws(() => readAnswer(answerOf(status, body)), { name: 'ProviderRefusal', status, providerCode: 21211 }, String(status));
    });
  });

  test('throws a ProviderRefusal without a code for an answer that names none under codeKey, or is no JSON', () => {
    const answers = [answerOf(400, { errorCode: 21211 }), answerOf(503, { code: 'unavailable' }), { status: 502, text: '<html>Bad Gateway</html>' }, { status: 503, text: '' }];

    answers.forEach((answer) => {
      assert.throws(() => readAnswer(answer), { name: 'ProviderRefusal', status: answer.status, providerCode: null }, answer.text);
    });
  });
});

describe('isRefusalByServer', () => {
  test('is true of a limit, 429, and of a fault of the server, 500 and above, and false of every other refusal', () => {
    [429, 500, 502, 503, 504, 599].forEach((status) => assert.equal(isRefusalByServer(refusalOf(status)), true, String(status)));
    [302, 400, 401, 403, 404, 409, 413, 422, 428, 499].forEach((status) => assert.equal(isRefusalByServer(refusalOf(status)), false, String(status)));
  });
});

describe('classifyServerRefusal', () => {
  test('is temporary, another provider or a later attempt may send: rate-limited for a 429, unavailable for a fault of the server', () => {
    assert.deepEqual(classifyServerRefusal(refusalOf(429, 20429)), { kind: CHANNEL_FAILURE.TEMPORARY, reason: PROVIDER_FAILURE_REASON.RATE_LIMITED });
    [500, 502, 503, 504].forEach((status) => {
      assert.deepEqual(classifyServerRefusal(refusalOf(status)), { kind: CHANNEL_FAILURE.TEMPORARY, reason: PROVIDER_FAILURE_REASON.UNAVAILABLE }, String(status));
    });
  });
});

describe('toCodeReason', () => {
  test('names a reason by the code of an answer or by its status, after "code-"', () => {
    assert.equal(toCodeReason(400), 'code-400');
    assert.equal(toCodeReason('SENDER_ID_MISMATCH'), 'code-SENDER_ID_MISMATCH');
  });
});

describe('classifyAppRefusal', () => {
  test('is refused, a person must fix it: auth for a 401 whatever its code, otherwise "code-" and the code of the answer, or its status without one', () => {
    const cases = [
      [refusalOf(401, 20003), PROVIDER_FAILURE_REASON.AUTH],
      [refusalOf(401), PROVIDER_FAILURE_REASON.AUTH],
      [refusalOf(400, 21408), 'code-21408'],
      [refusalOf(404, 20404), 'code-20404'],
      [refusalOf(403), 'code-403'],
      [refusalOf(422, 0), 'code-0'],
    ];

    cases.forEach(([refusal, reason]) => {
      assert.deepEqual(classifyAppRefusal(refusal), { kind: CHANNEL_FAILURE.REFUSED, reason }, refusal.message);
    });
  });

  test('reads the code of a 401 before its status when the code comes first, and a 401 without a code still as the credentials', () => {
    const cases = [
      [refusalOf(401, 'THIRD_PARTY_AUTH_ERROR'), 'code-THIRD_PARTY_AUTH_ERROR'],
      [refusalOf(401, 20003), 'code-20003'],
      [refusalOf(401), PROVIDER_FAILURE_REASON.AUTH],
      [refusalOf(403, 'SENDER_ID_MISMATCH'), 'code-SENDER_ID_MISMATCH'],
      [refusalOf(400), 'code-400'],
    ];

    cases.forEach(([refusal, reason]) => {
      assert.deepEqual(classifyAppRefusal(refusal, { isCodeFirst: true }), { kind: CHANNEL_FAILURE.REFUSED, reason }, refusal.message);
    });
    assert.deepEqual(classifyAppRefusal(refusalOf(401, 'THIRD_PARTY_AUTH_ERROR'), { isCodeFirst: false }), { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.AUTH });
  });
});

describe('classifyWayFailure', () => {
  test('is temporary without a reason for an error of no call: a provider reads its refusals before', () => {
    [new TypeError('Unexpected'), new Error('Unexpected'), new AppError(ERROR_CODE.UPSTREAM_ERROR), refusalOf(503), null, undefined].forEach((error) => {
      assert.deepEqual(classifyWayFailure(error), TEMPORARY, String(error));
    });
  });

  test('is refused for an address that is no URL: the settings need a person', () => {
    assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.INVALID_URL)), { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.ADDRESS });
  });

  test('is refused for a private address a fetch of an address from outside refuses, and for a redirect it never follows: nothing was sent', () => {
    assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.REFUSED_ADDRESS)), { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.PRIVATE_ADDRESS });
    assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.TOO_MANY_REDIRECTS)), { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.REDIRECT });
    assert.deepEqual(classifyWayFailure(new UpstreamError(UPSTREAM_FAILURE.REFUSED_ADDRESS, { service: SERVICE })), { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.PRIVATE_ADDRESS });
  });

  test('is unknown for a deadline, whatever code it carries: the provider may have taken the message', () => {
    [undefined, 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'].forEach((code) => {
      assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.TIMEOUT, code)), { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.TIMEOUT }, String(code));
    });
  });

  test('is temporary for a socket that never reached the provider, the connect deadline of fetch() among them: the next provider may send at once', () => {
    UNREACHED_CODES.forEach((code) => assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.NETWORK, code)), UNREACHED, code));
  });

  test('is refused for a TLS the app cannot set up: every certificate code the channels know, and https to a port that speaks plain http', () => {
    assert.ok(['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_SSL_WRONG_VERSION_NUMBER'].every((code) => TLS_FAILURE_CODES.includes(code)));
    TLS_FAILURE_CODES.forEach((code) => assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.NETWORK, code)), TLS_REFUSED, code));
  });

  test('is unknown for a connection cut after the request may have gone, a network failure without a code, and any other failure of the call', () => {
    const refusedReasons = [UPSTREAM_FAILURE.INVALID_URL, UPSTREAM_FAILURE.REFUSED_ADDRESS, UPSTREAM_FAILURE.TOO_MANY_REDIRECTS];
    const otherReasons = Object.values(UPSTREAM_FAILURE)
      .filter((reason) => ![UPSTREAM_FAILURE.NETWORK, UPSTREAM_FAILURE.TIMEOUT, ...refusedReasons].includes(reason));

    CUT_CODES.forEach((code) => assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.NETWORK, code)), INTERRUPTED, code));
    assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.NETWORK)), INTERRUPTED);
    assert.deepEqual(classifyWayFailure(wayFailureOf(UPSTREAM_FAILURE.NETWORK, '')), INTERRUPTED);
    otherReasons.forEach((reason) => assert.deepEqual(classifyWayFailure(wayFailureOf(reason, 'ECONNREFUSED')), INTERRUPTED, reason));
  });

  test('reads the UpstreamError itself as it reads the AppError a fetch rejects with', () => {
    assert.deepEqual(classifyWayFailure(new UpstreamError(UPSTREAM_FAILURE.NETWORK, { service: SERVICE, code: 'ECONNREFUSED' })), UNREACHED);
    assert.deepEqual(classifyWayFailure(new UpstreamError(UPSTREAM_FAILURE.NETWORK, { service: SERVICE, code: 'CERT_HAS_EXPIRED' })), TLS_REFUSED);
  });

  test('reads what fetch() gives a certificate it does not trust and https to a plain http port as a refused TLS, and no request reaches the server', async (t) => {
    const untrusted = await createUntrustedServer(t);
    const plainRequests = [];
    const plainPort = await listen(t, http.createServer((request, response) => {
      plainRequests.push(request.url);
      response.end();
    }));
    const errors = await Promise.all([post(`${untrusted.url}/sms`), post(`https://${LOOPBACK}:${plainPort}/sms`)].map((call) => rejectionOf(call)));

    assert.deepEqual(errors.map((error) => classifyWayFailure(error)), [TLS_REFUSED, TLS_REFUSED]);
    assert.deepEqual([untrusted.requests, plainRequests], [[], []]);
  });

  test('reads a connection whose TLS never gets an answer as surely unsent: the connect deadline of fetch() ends it before channelTimeout does', async (t) => {
    const url = await createSilentServer(t);

    assert.deepEqual(classifyWayFailure(await rejectionOf(post(`${url}/sms`))), UNREACHED);
  });
});
