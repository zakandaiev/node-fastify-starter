import { signInForNativeApp } from '#core/auth/account.js';
import {
  assertNativeSettings,
  deleteExpiredSignInCodes,
  exchangeSignInCode,
  issueSignInCode,
  readNativeSettings,
} from '#core/auth/sign-in-code.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { profileOf } from '#root/tests/helper/session.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { randomToken } from '#utils/random.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const APP_LINK = 'https://link.example.com/native';
const SCHEME_LINK = 'com.example.app:/oauth';
const NATIVE_ENV = Object.freeze({ APP_NATIVE_REDIRECT_URIS: `${SCHEME_LINK},${APP_LINK}` });

const VERIFIER = randomToken();
const CHALLENGE = sha256(VERIFIER, 'base64url');
const CLIENT = Object.freeze({ userAgent: 'sign-in-code-test-agent', ip: '203.0.113.7' });

const ISSUE_REFUSAL = /^issueSignInCode\(\{ userId, codeChallenge \}\) requires/;
const NO_TRANSACTION_MESSAGE = 'issueSignInCode({ userId, codeChallenge }) runs inside withTransaction(), with the sign-in it hands over';
const EXCHANGE_REFUSAL = 'exchangeSignInCode({ code, verifier, client, isAbandoned }) requires the code of the deep link, the client of the request, readClient(request), and isAbandoned(), which tells whether it has gone';
const VERIFIER_REFUSAL = /^toCodeChallenge\(verifier\) requires a verifier of RFC 7636/;
const CLEANUP_REFUSAL = 'deleteExpiredSignInCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer';
const NATIVE_SIGN_IN_REFUSAL = 'signInForNativeApp({ providerId, profile, grant, codeChallenge, request }) requires the code challenge of the app: the SHA-256 of its verifier in base64url';

function originMessage(origin) {
  return `config.oauth.native names a deep link of ${origin}, an origin of config.cors.allowedOrigins: the pages of the site would read the code of a sign-in there`;
}

function isAbandoned() {
  return false;
}

function runInConfig(fn, config = createTestConfig({ env: NATIVE_ENV })) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

describe('readNativeSettings', () => {
  test('is null while config.oauth.native lists no deep link, as by default', () => {
    assert.equal(readNativeSettings(createTestConfig()), null);
  });

  test('gives the deep links and the life of a code while the list holds one', () => {
    assert.deepEqual(readNativeSettings(createTestConfig({ env: NATIVE_ENV })), { redirectUris: [SCHEME_LINK, APP_LINK], codeTtl: '1m' });
    assert.deepEqual(readNativeSettings(createTestConfig({ oauth: { native: { redirectUris: [APP_LINK], codeTtl: '30s' } } })), {
      redirectUris: [APP_LINK],
      codeTtl: '30s',
    });
  });
});

describe('assertNativeSettings', () => {
  test('takes no deep link, one of a reverse-domain scheme and an app link on a host apart from the site, whatever the origins of the site', () => {
    const configs = [
      createTestConfig(),
      createTestConfig({ env: NATIVE_ENV }),
      createTestConfig({ env: { ...NATIVE_ENV, APP_CORS_ORIGINS: 'https://www.app.test, http://localhost:5173' } }),
      createTestConfig({ env: { APP_NATIVE_REDIRECT_URIS: 'https://app.test.example.com/native, test.app:/oauth' } }),
    ];

    configs.forEach((config) => assert.equal(assertNativeSettings(config), true));
  });

  test('refuses an app link on the origin of the app or on one APP_CORS_ORIGINS adds, its path whatever it is: the pages of the site would read the code', () => {
    const cases = [
      [{ APP_NATIVE_REDIRECT_URIS: 'https://app.test/native' }, 'https://app.test'],
      [{ APP_NATIVE_REDIRECT_URIS: `${SCHEME_LINK}, https://app.test/` }, 'https://app.test'],
      [{ APP_NATIVE_REDIRECT_URIS: 'https://www.app.test/app/sign-in', APP_CORS_ORIGINS: 'https://www.app.test' }, 'https://www.app.test'],
      [{ APP_NATIVE_REDIRECT_URIS: 'https://localhost:5173/native', APP_CORS_ORIGINS: 'https://localhost:5173' }, 'https://localhost:5173'],
    ];

    cases.forEach(([env, origin]) => {
      assert.throws(() => assertNativeSettings(createTestConfig({ env })), { name: 'TypeError', message: originMessage(origin) }, env.APP_NATIVE_REDIRECT_URIS);
    });
  });

  test('refuses an app link on the origin of the frontend of APP_SITE_HOST, with APP_CORS_ORIGINS unset: the pages of that frontend would read the code', () => {
    const env = { ...SITE_TEST_ENV, APP_NATIVE_REDIRECT_URIS: `${SCHEME_LINK}, https://www.app.test/native` };

    assert.throws(() => assertNativeSettings(createTestConfig({ env })), { name: 'TypeError', message: originMessage('https://www.app.test') });
  });
});

describe('issueSignInCode: what it refuses', () => {
  test('refuses what is no id of a user and a code challenge that is not 43 characters of base64url as an encoder writes them, before it looks for a transaction', () => {
    const cases = [
      { userId: 'not-a-uuid', codeChallenge: CHALLENGE },
      { codeChallenge: CHALLENGE },
      { userId: uuidv7(), codeChallenge: CHALLENGE.slice(1) },
      { userId: uuidv7(), codeChallenge: `${CHALLENGE.slice(0, -1)}+` },
      { userId: uuidv7(), codeChallenge: `${CHALLENGE}=` },
      { userId: uuidv7() },
    ];

    return Promise.all(cases.map((options) => assert.rejects(issueSignInCode(options), { name: 'TypeError', message: ISSUE_REFUSAL }, JSON.stringify(options))));
  });

  test('runs inside a transaction alone: the code goes back with the sign-in it hands over, or not at all', async () => {
    await assert.rejects(runInConfig(() => issueSignInCode({ userId: uuidv7(), codeChallenge: CHALLENGE })), { name: 'Error', message: NO_TRANSACTION_MESSAGE });
  });
});

describe('exchangeSignInCode: what it refuses', () => {
  test('refuses a code that is not 43 characters of base64url as an encoder writes them, a client that is no object and an isAbandoned that is no function, before a statement goes', async () => {
    const code = randomToken();
    const cases = [
      { code: code.slice(1) },
      { code: `${code.slice(0, -1)}=` },
      { code: undefined },
      { client: undefined },
      { client: 'client' },
      { isAbandoned: undefined },
      { isAbandoned: true },
    ];

    await Promise.all(cases.map((options) => assert.rejects(exchangeSignInCode({
      code,
      verifier: VERIFIER,
      client: CLIENT,
      isAbandoned,
      ...options,
    }), { name: 'TypeError', message: EXCHANGE_REFUSAL }, JSON.stringify(options))));
  });

  test('refuses a verifier RFC 7636 does not take, before a statement goes', async () => {
    const verifiers = [undefined, '', VERIFIER.slice(1), `${VERIFIER}+`, 'x'.repeat(129)];

    await Promise.all(verifiers.map((verifier) => assert.rejects(exchangeSignInCode({
      code: randomToken(),
      verifier,
      client: CLIENT,
      isAbandoned,
    }), { name: 'TypeError', message: VERIFIER_REFUSAL }, String(verifier))));
  });
});

describe('deleteExpiredSignInCodes: what it refuses', () => {
  test('refuses a keepFor that is not a positive duration and a limit that is not a positive integer, before a statement goes', async () => {
    const calls = [
      ...[undefined, null, '', '1', 1, '0s', '-1d', '1 day'].map((keepFor) => ({ keepFor, limit: 1000 })),
      ...[undefined, null, 0, -1, 1.5, '2', Number.NaN].map((limit) => ({ keepFor: '1d', limit })),
    ];

    await Promise.all(calls.map((call) => assert.rejects(deleteExpiredSignInCodes(call), { name: 'TypeError', message: CLEANUP_REFUSAL }, JSON.stringify(call))));
    await assert.rejects(deleteExpiredSignInCodes(), { name: 'TypeError', message: CLEANUP_REFUSAL });
  });
});

describe('signInForNativeApp: what it refuses', () => {
  test('refuses a code challenge that is not 43 characters of base64url as an encoder writes them, before it reads the provider or the profile', async () => {
    const values = [undefined, '', CHALLENGE.slice(1), `${CHALLENGE.slice(0, -1)}+`, VERIFIER.slice(0, 20)];

    await Promise.all(values.map((codeChallenge) => assert.rejects(runInConfig(() => signInForNativeApp({
      providerId: 'unknown',
      profile: null,
      codeChallenge,
    })), { name: 'TypeError', message: NATIVE_SIGN_IN_REFUSAL }, String(codeChallenge))));
  });

  test('refuses a provider the config does not know and a profile that is not mapped, as a sign-in through a provider does, before a statement goes', async () => {
    await assert.rejects(
      runInConfig(() => signInForNativeApp({ providerId: 'unknown', profile: profileOf(), codeChallenge: CHALLENGE })),
      { name: 'TypeError', message: /requires the id of a provider of config\.oauth$/ },
    );
    await assert.rejects(
      runInConfig(() => signInForNativeApp({ providerId: 'google', profile: { subject: '' }, codeChallenge: CHALLENGE })),
      { name: 'TypeError', message: /requires the profile of a provider/ },
    );
  });
});
