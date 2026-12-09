import { createCaptchaConfig } from '#config/captcha.js';
import { assertCaptchaAction, assertCaptchaConfig, verifyCaptcha } from '#core/captcha/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { findUpstreamError } from '#core/http/index.js';
import { createLogger } from '#core/logger/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { CAPTCHA_REFUSAL } from '#enums/captcha-refusal.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import {
  answerSiteverify,
  CAPTCHA_TEST_ENV,
  CAPTCHA_TEST_TOKEN,
  createSiteverifyReceiver,
  refuseSiteverify,
} from '#root/tests/helper/captcha.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { assertAppError, assertTypeError } from '#root/tests/helper/error.js';
import { createLogSink } from '#root/tests/helper/log.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { mapSeries } from '#utils/async.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const SECRET = CAPTCHA_TEST_ENV.APP_RECAPTCHA_SECRET;
const ACTION = CAPTCHA_ACTION.PHONE_CODE;

const SERVICE = 'recaptcha';
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';
const JSON_MEDIA_TYPE = 'application/json';

const UPSTREAM = Object.freeze({ code: 'UPSTREAM_ERROR', statusCode: 502 });

const ACTION_MESSAGE = `requires an action of src/enums/captcha-action.js: ${Object.values(CAPTCHA_ACTION).join(', ')}`;
const VERIFY_SIGNATURE = 'verifyCaptcha(token, { action })';
const SECRET_MESSAGE = 'config.captcha requires secret to be a non-empty string, or null with the checks off';
const URL_MESSAGE = 'config.captcha requires verifyUrl to be an https URL without credentials, http only on a loopback host';
const LOW_SCORE_MESSAGE = 'config.captcha requires lowScore to be a number from 0 to 1';

const SHORT_TIMEOUT = '0.2s';

async function openSiteverify(t, {
  respond,
  env = CAPTCHA_TEST_ENV,
  captcha = {},
  http = {},
} = {}) {
  const receiver = await createSiteverifyReceiver(t, respond);
  const sink = createLogSink();
  const config = createTestConfig({ env, captcha: { verifyUrl: receiver.verifyUrl, ...captcha }, http });
  const context = createContext({ config, log: createLogger({ level: 'debug', stream: sink.stream }) });

  function verifyWith(...args) {
    return runInContext(context, () => verifyCaptcha(...args));
  }

  function verify(token = CAPTCHA_TEST_TOKEN) {
    return verifyWith(token, { action: ACTION });
  }

  return {
    receiver,
    sink,
    verify,
    verifyWith,
  };
}

// The answers in the order the checks come in: a test asks one check at a time.
function answerInTurn(answers) {
  const left = [...answers];

  return () => left.shift();
}

function answerWith(answer) {
  return () => answer;
}

function answerWithout(name, fields = {}) {
  const answer = answerSiteverify(fields);
  const { [name]: left, ...body } = answer.body;

  return { ...answer, body };
}

function passOf(score) {
  return { isPassed: true, score, isLowScore: score < createCaptchaConfig({}).lowScore };
}

function describeFailure(error) {
  assertAppError(error, UPSTREAM);

  const upstreamError = findUpstreamError(error);

  return {
    reason: upstreamError.reason,
    service: upstreamError.service,
    method: upstreamError.method,
    status: upstreamError.status,
    check: upstreamError.check,
    errorCodes: upstreamError.errorCodes,
  };
}

function failureOf(check, errorCodes, { reason = UPSTREAM_FAILURE.INVALID_ANSWER, status = 200 } = {}) {
  return {
    reason,
    service: SERVICE,
    method: 'POST',
    status,
    check,
    errorCodes,
  };
}

async function verifyInTurn(verify, count) {
  return mapSeries(Array.from({ length: count }, (item, index) => index), () => verify());
}

async function failInTurn(verify, count) {
  return mapSeries(Array.from({ length: count }, (item, index) => index), async () => describeFailure(await rejectionOf(verify())));
}

describe('assertCaptchaConfig', () => {
  test('takes the section with the secret and without it, a score from 0 to 1 and plain http on a loopback host', () => {
    const verifyUrls = ['http://127.0.0.1:4000/siteverify', 'http://localhost/siteverify', 'http://[::1]:8080/siteverify', 'https://www.recaptcha.net/recaptcha/api/siteverify'];
    const sections = [
      createCaptchaConfig({}),
      createCaptchaConfig(CAPTCHA_TEST_ENV),
      createTestConfig().captcha,
      { ...createCaptchaConfig({}), lowScore: 0 },
      { ...createCaptchaConfig({}), lowScore: 1 },
      ...verifyUrls.map((verifyUrl) => ({ ...createCaptchaConfig({}), verifyUrl })),
    ];

    sections.forEach((section) => assert.equal(assertCaptchaConfig(section), true, inspect(section)));
  });

  test('refuses a secret that is not a text, a verify address the secret could leak through, and a score that is not a number from 0 to 1', () => {
    const base = createCaptchaConfig(CAPTCHA_TEST_ENV);
    const verifyUrls = [
      'http://www.google.com/recaptcha/api/siteverify',
      'https://user:pass@www.google.com/recaptcha/api/siteverify',
      'ftp://127.0.0.1/siteverify',
      'www.google.com/recaptcha/api/siteverify',
      '',
      undefined,
    ];
    const cases = [
      ...['', 0, undefined, false].map((secret) => [{ ...base, secret }, SECRET_MESSAGE]),
      ...verifyUrls.map((verifyUrl) => [{ ...base, verifyUrl }, URL_MESSAGE]),
      ...['0,3', '0.5', Number.NaN, -0.1, 1.1, Number.POSITIVE_INFINITY, null, undefined].map((lowScore) => [{ ...base, lowScore }, LOW_SCORE_MESSAGE]),
      [undefined, SECRET_MESSAGE],
      [null, SECRET_MESSAGE],
    ];

    cases.forEach(([section, message]) => {
      assert.throws(() => assertCaptchaConfig(section), (error) => assertTypeError(error, message), inspect(section));
    });
  });
});

describe('assertCaptchaAction', () => {
  test('takes every action of the catalog', () => {
    Object.values(CAPTCHA_ACTION).forEach((action) => assert.equal(assertCaptchaAction(action), true));
  });

  test('refuses an action off the catalog, in another case or alphabet too, and names what it checks', () => {
    ['PHONE_CODE', 'phone-code', 'login', '', undefined, null, true, 1, {}, [ACTION]].forEach((action) => {
      assert.throws(() => assertCaptchaAction(action), (error) => assertTypeError(error, `security.captcha ${ACTION_MESSAGE}`), inspect(action));
      assert.throws(() => assertCaptchaAction(action, 'route.captcha'), (error) => assertTypeError(error, `route.captcha ${ACTION_MESSAGE}`), inspect(action));
    });
  });
});

describe('verifyCaptcha: the check', () => {
  test('posts the secret and the token alone as a form, takes JSON, and resolves with the score of a pass', async (t) => {
    const { receiver, verify } = await openSiteverify(t);

    assert.deepEqual(await verify(), passOf(0.9));

    const [check] = receiver.findChecks();

    assert.equal(receiver.requests.length, 1);
    assert.equal(check.method, 'POST');
    assert.equal(check.headers['content-type'], FORM_CONTENT_TYPE);
    assert.equal(check.headers.accept, JSON_MEDIA_TYPE);
    assert.deepEqual(check.body, { secret: SECRET, response: CAPTCHA_TEST_TOKEN });
  });

  test('ignores the fields of an answer it does not read', async (t) => {
    const { verify } = await openSiteverify(t, { respond: answerWith(answerSiteverify({ score: 0.7, risk: { reasons: ['AUTOMATION'] }, apk_package_name: null })) });

    assert.deepEqual(await verify(), passOf(0.7));
  });

  test('passes a score under config.captcha.lowScore as low and one at it as not', async (t) => {
    const scores = [1, 0.9, 0.7, 0.5, 0.3, 0.1, 0];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(scores.map((score) => answerSiteverify({ score }))) });
    const verdicts = await verifyInTurn(verify, scores.length);

    assert.deepEqual(verdicts, scores.map((score) => passOf(score)));
    assert.deepEqual(verdicts.map((verdict) => verdict.isLowScore), [false, false, false, false, true, true, true]);
  });

  test('takes the threshold of config.captcha.lowScore', async (t) => {
    const { verify } = await openSiteverify(t, { respond: answerWith(answerSiteverify({ score: 0.7 })), captcha: { lowScore: 0.8 } });

    assert.deepEqual(await verify(), { isPassed: true, score: 0.7, isLowScore: true });
  });
});

describe('verifyCaptcha: what it refuses itself', () => {
  test('refuses a token that is missing or is no printable ASCII without a space, a header sent twice among them, and asks Google nothing', async (t) => {
    const { receiver, verifyWith } = await openSiteverify(t);
    const missing = [undefined, null, '', 0, ['token']];
    const malformed = [
      `${CAPTCHA_TEST_TOKEN}, ${CAPTCHA_TEST_TOKEN}`,
      'a token',
      'tab\ttoken',
      'line\ntoken',
      `token${String.fromCharCode(0)}`,
      `t${String.fromCharCode(0xFC)}ken`,
      `token${String.fromCharCode(0x7F)}`,
    ];
    const verdicts = await Promise.all([...missing, ...malformed].map((token) => verifyWith(token, { action: ACTION })));

    assert.deepEqual(verdicts, [
      ...missing.map(() => ({ isPassed: false, reason: CAPTCHA_REFUSAL.MISSING_TOKEN })),
      ...malformed.map(() => ({ isPassed: false, reason: CAPTCHA_REFUSAL.MALFORMED_TOKEN })),
    ]);
    assert.equal(receiver.requests.length, 0);
  });
});

describe('verifyCaptcha: a token Google refuses', () => {
  test('refuses an invalid token, and a spent or expired one, with the codes Google gave', async (t) => {
    const answers = [
      refuseSiteverify('invalid-input-response'),
      refuseSiteverify('timeout-or-duplicate'),
      refuseSiteverify('invalid-input-response', 'timeout-or-duplicate'),
      { status: 200, body: { success: 'false', 'error-codes': ['invalid-input-response'] } },
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await verifyInTurn(verify, answers.length), [
      { isPassed: false, reason: CAPTCHA_REFUSAL.INVALID_TOKEN, errorCodes: ['invalid-input-response'] },
      { isPassed: false, reason: CAPTCHA_REFUSAL.EXPIRED_TOKEN, errorCodes: ['timeout-or-duplicate'] },
      { isPassed: false, reason: CAPTCHA_REFUSAL.EXPIRED_TOKEN, errorCodes: ['invalid-input-response', 'timeout-or-duplicate'] },
      { isPassed: false, reason: CAPTCHA_REFUSAL.INVALID_TOKEN, errorCodes: ['invalid-input-response'] },
    ]);
  });

  test('refuses a token solved on a host outside the origins of the app, and names the host only when it is one', async (t) => {
    const answers = [
      answerSiteverify({ hostname: 'evil.test' }),
      answerSiteverify({ hostname: 'app.test.evil.test' }),
      answerSiteverify({ hostname: 'sub.app.test' }),
      answerSiteverify({ hostname: 'evilapp.test' }),
      answerWithout('hostname'),
      answerSiteverify({ hostname: 'not a host!' }),
      answerSiteverify({ hostname: 42 }),
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await verifyInTurn(verify, answers.length), [
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'evil.test' },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'app.test.evil.test' },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'sub.app.test' },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'evilapp.test' },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME },
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME },
    ]);
  });

  test('takes the host of the app and of APP_CORS_ORIGINS in any case', async (t) => {
    const hostnames = ['APP.TEST', 'app.test', 'localhost', 'Front.Example.com'];
    const { verify } = await openSiteverify(t, {
      respond: answerInTurn(hostnames.map((hostname) => answerSiteverify({ hostname }))),
      env: { ...CAPTCHA_TEST_ENV, APP_CORS_ORIGINS: 'http://localhost:5173,https://front.example.com' },
    });

    assert.deepEqual(await verifyInTurn(verify, hostnames.length), hostnames.map(() => passOf(0.9)));
  });

  test('takes a token solved on the frontend of APP_SITE_HOST in any case, beside one of the host of the app, and still refuses one of a host beside them that no list names', async (t) => {
    const answers = ['www.app.test', 'WWW.App.Test', 'app.test', 'blog.app.test'].map((hostname) => answerSiteverify({ hostname }));
    const { verify } = await openSiteverify(t, {
      respond: answerInTurn(answers),
      env: { ...CAPTCHA_TEST_ENV, ...SITE_TEST_ENV },
    });

    assert.deepEqual(await verifyInTurn(verify, answers.length), [
      passOf(0.9),
      passOf(0.9),
      passOf(0.9),
      { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'blog.app.test' },
    ]);
  });

  test('refuses a token of another action, or of none, takes the action in any case, and names the one it got only in the alphabet of an action', async (t) => {
    const longest = `a/${'b'.repeat(97)}_`;
    const answers = [
      answerSiteverify({ action: 'login' }),
      answerSiteverify({ action: longest }),
      answerSiteverify({ action: `${longest}c` }),
      answerSiteverify({ action: '' }),
      answerWithout('action'),
      answerSiteverify({ action: '<script>' }),
      answerSiteverify({ action: 'PHONE_CODE' }),
      answerSiteverify({ action: 'Phone_Code' }),
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.equal(longest.length, 100);
    assert.deepEqual(await verifyInTurn(verify, answers.length), [
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION, answeredAction: 'login' },
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION, answeredAction: longest },
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION },
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION },
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION },
      { isPassed: false, reason: CAPTCHA_REFUSAL.WRONG_ACTION },
      passOf(0.9),
      passOf(0.9),
    ]);
  });

  test('checks the host before the action', async (t) => {
    const { verify } = await openSiteverify(t, { respond: answerWith(answerSiteverify({ hostname: 'evil.test', action: 'login' })) });

    assert.deepEqual(await verify(), { isPassed: false, reason: CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, hostname: 'evil.test' });
  });
});

describe('verifyCaptcha: what is no fault of the token', () => {
  test('rejects with UPSTREAM_ERROR the codes of a broken secret or request, an unknown code, and a refusal of the token beside one of those', async (t) => {
    const codes = [
      ['missing-input-secret'],
      ['invalid-input-secret'],
      ['bad-request'],
      ['missing-input-response'],
      ['some-new-code'],
      ['invalid-input-response', 'bad-request'],
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(codes.map((list) => refuseSiteverify(...list))) });

    assert.deepEqual(await failInTurn(verify, codes.length), codes.map((list) => failureOf('error-codes', list.join(', '))));
  });

  test('rejects a success with any code, one of the token too, as Google answers past the free quota with 0.9 for bots too, and keeps only what reads as text of the codes', async (t) => {
    const answers = [
      answerSiteverify({ 'error-codes': ['Over free quota.'] }),
      answerSiteverify({ 'error-codes': [`bad${String.fromCharCode(1)}code`, 'bad-request', 42] }),
      answerSiteverify({ 'error-codes': 'Over free quota.' }),
      answerSiteverify({ 'error-codes': [String.fromCharCode(7)] }),
      answerSiteverify({ 'error-codes': ['timeout-or-duplicate'] }),
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await failInTurn(verify, answers.length), [
      failureOf('error-codes', 'Over free quota.'),
      failureOf('error-codes', 'bad-request'),
      failureOf('error-codes', 'Over free quota.'),
      failureOf('error-codes', undefined),
      failureOf('error-codes', 'timeout-or-duplicate'),
    ]);
  });

  test('cuts the codes it keeps to config.http.errorBodyMaxLength', async (t) => {
    const long = 'x'.repeat(100);
    const { verify } = await openSiteverify(t, { respond: answerWith(refuseSiteverify(long, long)), http: { errorBodyMaxLength: 50 } });
    const failure = describeFailure(await rejectionOf(verify()));

    assert.equal(failure.errorCodes.length, 50);
    assert.ok(failure.errorCodes.startsWith('x'.repeat(40)));
  });

  test('rejects a refusal without codes, and a success that is not true', async (t) => {
    const answers = [
      { status: 200, body: { success: false } },
      { status: 200, body: { success: false, 'error-codes': [] } },
      answerSiteverify({ success: 'true' }),
      answerSiteverify({ success: 1 }),
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await failInTurn(verify, answers.length), answers.map(() => failureOf('success', undefined)));
  });

  test('rejects a success without a score from 0 to 1: the secret of a v2 key, which never scores', async (t) => {
    const answers = [
      answerWithout('score'),
      ...['0.9', 1.5, -0.1, null].map((score) => answerSiteverify({ score })),
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await failInTurn(verify, answers.length), answers.map(() => failureOf('score', undefined)));
  });

  test('checks the score before the host and the action: a v2 key fails every request alike', async (t) => {
    const { verify } = await openSiteverify(t, { respond: answerWith(answerWithout('score', { hostname: 'evil.test', action: 'login' })) });

    assert.deepEqual(describeFailure(await rejectionOf(verify())), failureOf('score', undefined));
  });

  test('rejects an answer that is no JSON object, and a status that is not a success', async (t) => {
    const answers = [
      { status: 200, body: '<html>' },
      { status: 200, body: [answerSiteverify().body] },
      { status: 200 },
      { status: 500, body: { success: false } },
      { status: 429 },
    ];
    const { verify } = await openSiteverify(t, { respond: answerInTurn(answers) });

    assert.deepEqual(await failInTurn(verify, answers.length), [
      failureOf('json', undefined),
      failureOf('json', undefined),
      failureOf('json', undefined),
      failureOf(undefined, undefined, { reason: UPSTREAM_FAILURE.STATUS, status: 500 }),
      failureOf(undefined, undefined, { reason: UPSTREAM_FAILURE.STATUS, status: 429 }),
    ]);
  });

  test('rejects a check that does not answer within config.http.timeout, and one that finds nothing at the address, and names the masked address', async (t) => {
    const { receiver, verify } = await openSiteverify(t, { respond: answerWith({ isHanging: true }), http: { timeout: SHORT_TIMEOUT } });
    const hanging = await rejectionOf(verify());
    const closedPort = await getFreePort();
    const closed = await openSiteverify(t, { captcha: { verifyUrl: `http://127.0.0.1:${closedPort}/recaptcha/api/siteverify` } });
    const refused = await rejectionOf(closed.verify());

    assertAppError(hanging, UPSTREAM);
    assertAppError(refused, UPSTREAM);
    assert.deepEqual(
      [hanging, refused].map((error) => findUpstreamError(error)).map(({ reason, service, url }) => ({ reason, service, url })),
      [
        { reason: UPSTREAM_FAILURE.TIMEOUT, service: SERVICE, url: receiver.verifyUrl },
        { reason: UPSTREAM_FAILURE.NETWORK, service: SERVICE, url: `http://127.0.0.1:${closedPort}/recaptcha/api/siteverify` },
      ],
    );
  });
});

describe('verifyCaptcha: misuse and secrets', () => {
  test('throws a TypeError without the secret in the config and for an action off the catalog, and asks Google nothing', async (t) => {
    const off = await openSiteverify(t, { env: {} });
    const { receiver, verifyWith } = await openSiteverify(t);
    const offError = await rejectionOf(off.verify());
    const actionErrors = await Promise.all([
      verifyWith(CAPTCHA_TEST_TOKEN, { action: 'login' }),
      verifyWith(CAPTCHA_TEST_TOKEN, {}),
      verifyWith(CAPTCHA_TEST_TOKEN),
    ].map((verdict) => rejectionOf(verdict)));

    assertTypeError(offError, `${VERIFY_SIGNATURE} requires config.captcha.secret: without it nothing is checked`);
    actionErrors.forEach((error) => assertTypeError(error, `${VERIFY_SIGNATURE} ${ACTION_MESSAGE}`));
    assert.equal(off.receiver.requests.length + receiver.requests.length, 0);
  });

  test('writes neither the secret nor the token into a log line or a failure', async (t) => {
    const answers = [answerSiteverify(), refuseSiteverify('timeout-or-duplicate'), refuseSiteverify('invalid-input-secret'), { status: 500 }];
    const { sink, verify } = await openSiteverify(t, { respond: answerInTurn(answers) });
    const outcomes = await mapSeries(answers, async () => {
      try {
        return await verify();
      } catch (error) {
        return findUpstreamError(error);
      }
    });
    const texts = [...sink.lines, ...outcomes].map((item) => JSON.stringify(item));

    assert.ok(sink.lines.length >= answers.length);
    texts.forEach((text) => {
      assert.ok(!text.includes(SECRET), text);
      assert.ok(!text.includes(CAPTCHA_TEST_TOKEN), text);
    });
  });
});
