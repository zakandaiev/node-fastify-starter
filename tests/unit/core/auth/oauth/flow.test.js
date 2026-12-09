import {
  isAllowedTarget,
  isNativeTarget,
  readFlowCookies,
  setFlowCookies,
  setPostedNameCookie,
  takeFlowCookies,
  toCallbackLocation,
  toFailureLocation,
  toFormFailureLocation,
  toNativeLocation,
  toSuccessLocation,
} from '#core/auth/oauth/flow.js';
import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { buildTestApp } from '#root/tests/helper/app.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { toDate } from '#utils/date.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { uuidv7 } from '#utils/id.js';
import { REDIRECT_PATH_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CALLBACK_PATH = '/api/v1/auth/mock/callback';
const HTTP_ENV = Object.freeze({ APP_PROTOCOL: 'http' });
const HTTPS_ENV = Object.freeze({ APP_PROTOCOL: 'https' });

const STATE = encodeBase64Url(Buffer.alloc(32, 0x5a));
const VERIFIER = encodeBase64Url(Buffer.alloc(32, 0xa5));
const OTHER_STATE = encodeBase64Url(Buffer.alloc(32, 0x69));
const SID = uuidv7();

const LOGIN_STATE = `${STATE}.${VERIFIER}.login`;
const LINK_STATE = `${STATE}.${VERIFIER}.link.${SID}`;
const TARGET = '/settings?tab=accounts#list';

// The last character carries two bits that must be zero: "x" in place of "w" decodes to the same bytes.
const CHALLENGE = encodeBase64Url(Buffer.alloc(32, 0x3c));
const NON_CANONICAL_CHALLENGE = `${CHALLENGE.slice(0, -1)}x`;
const NATIVE_STATE = `${STATE}.${VERIFIER}.native.${CHALLENGE}`;
const NATIVE_LINKS = Object.freeze(['com.example.app:/oauth', 'https://link.example.com/native']);
const NATIVE_ENV = Object.freeze({ ...HTTP_ENV, APP_NATIVE_REDIRECT_URIS: NATIVE_LINKS.join(',') });
const NATIVE_CONFIG = createTestConfig({ env: NATIVE_ENV });

const SITE_CONFIG = createTestConfig({ env: SITE_TEST_ENV });

const POSTED_NAME = Object.freeze({ firstName: 'Anna', lastName: 'Kovalenko' });
const FIRST_NAME_ONLY = Object.freeze({ firstName: 'Anna', lastName: null });

const SET_REFUSAL = /^setFlowCookies\(reply, \{ path, state, verifier, sid, codeChallenge, target \}\) requires the path of the callback/;
const NAME_REFUSAL = /^setPostedNameCookie\(reply, \{ path, state, name \}\) requires the path of the callback/;
const CALLBACK_REFUSAL = /^toCallbackLocation\(config, path, params\) requires the path of the callback/;
const NATIVE_TARGET_REFUSAL = 'setFlowCookies(reply, { path, state, verifier, sid, codeChallenge, target }) requires a native sign-in to target a deep link of config.oauth.native.redirectUris';
const NATIVE_LOCATION_REFUSAL = 'toNativeLocation(config, { target, code }) requires a deep link of config.oauth.native.redirectUris and the code of the sign-in';

const STATE_TTL_SECONDS = 600;
const EPOCH = toDate(0);
const ATTRIBUTES = Object.freeze({ path: CALLBACK_PATH, httpOnly: true, sameSite: 'Lax' });
const CLEARED = Object.freeze({
  value: '',
  maxAge: 0,
  expires: EPOCH,
  ...ATTRIBUTES,
});

const START_QUERY = Object.freeze({
  type: 'object',
  properties: {
    redirect: { type: 'string', maxLength: REDIRECT_PATH_MAX_LENGTH },
    link: { type: 'boolean' },
  },
});

const SECTION_TARGETS = Object.freeze([
  '/auth',
  '/auth/',
  '/auth/login',
  '/auth/logout?next=/profile',
  '/auth?x=1',
  '/auth#top',
  '/AUTH/LOGIN',
  '/Auth',
  '/%61uth/login',
  '/%41UTH',
  '/auth%2Flogin',
  '/auth%2flogout',
]);

const UNSAFE_TARGETS = Object.freeze([
  '//evil.example.com',
  '/\\evil.example.com',
  '/.//evil.example.com',
  '/%2e/evil',
  'https://evil.example.com',
  'evil',
  '/a b',
  `/${'x'.repeat(REDIRECT_PATH_MAX_LENGTH)}`,
  '/%zz',
  '/%E2%9C',
  '',
  42,
  null,
  undefined,
]);

const ALLOWED_TARGETS = Object.freeze(['/', '/profile', TARGET, '/authors', '/a/auth', '/a/auth/login', '/%E2%9C%93']);

function readCookies(response) {
  return response.cookies.map((cookie) => ({ ...cookie }));
}

function toSetCookie(name, value) {
  return {
    name,
    value,
    maxAge: STATE_TTL_SECONDS,
    ...ATTRIBUTES,
  };
}

function toNameCookie(state, name) {
  return `${state}.${encodeBase64Url(JSON.stringify(name))}`;
}

function toCookieHeader(cookies) {
  return Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ');
}

function toRequest(config, { cookies = {}, query = {} } = {}) {
  return { server: { config }, headers: { cookie: toCookieHeader(cookies) }, query };
}

async function buildApp(t, { env = HTTP_ENV, ...sections } = {}) {
  const fastify = await buildTestApp({ ...sections, env: { ...REDIS_DOWN_ENV, ...(await createDownEnv()), ...env } });

  t.after(() => fastify.close());

  fastify.post('/set', async (request, reply) => ({ result: setFlowCookies(reply, { path: CALLBACK_PATH, ...request.body }) }));
  fastify.post('/name', async (request, reply) => ({ result: setPostedNameCookie(reply, { path: CALLBACK_PATH, ...request.body }) }));
  fastify.get('/read', async (request) => ({ flow: readFlowCookies(request) }));
  fastify.get('/take', async (request, reply) => ({ flow: takeFlowCookies(request, reply, { path: CALLBACK_PATH }) }));
  fastify.get('/start', { config: { failureLocation: toFailureLocation }, schema: { querystring: START_QUERY } }, async () => {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  });
  fastify.get('/callback', { config: { failureLocation: toFailureLocation } }, async (request, reply) => {
    takeFlowCookies(request, reply, { path: CALLBACK_PATH });

    throw new AppError(ERROR_CODE.IDENTITY_TAKEN);
  });
  fastify.post('/callback', { config: { failureLocation: toFormFailureLocation } }, async () => {
    throw new AppError(ERROR_CODE.VALIDATION_ERROR);
  });

  return fastify;
}

function setFlow(fastify, body) {
  return fastify.inject({ method: 'POST', url: '/set', payload: { state: STATE, verifier: VERIFIER, ...body } });
}

function setName(fastify, body) {
  return fastify.inject({ method: 'POST', url: '/name', payload: { state: STATE, ...body } });
}

function takeFlow(fastify, cookies) {
  return fastify.inject({ url: '/take', cookies });
}

async function readFlow(fastify, cookies) {
  const response = await fastify.inject({ url: '/read', cookies });

  return response.json().flow;
}

describe('setFlowCookies', () => {
  test('sets the state as state.verifier.login and the target in base64url, out of reach of scripts, on the path of the callback alone, for stateTtl', async (t) => {
    const fastify = await buildApp(t);
    const response = await setFlow(fastify, { target: TARGET });

    assert.deepEqual(response.json(), { result: true });
    assert.deepEqual(readCookies(response), [toSetCookie('oauthState', LOGIN_STATE), toSetCookie('oauthRedirect', encodeBase64Url(TARGET))]);
  });

  test('writes a link as state.verifier.link.<sid>, and clears the target of an earlier attempt when it has none', async (t) => {
    const fastify = await buildApp(t);
    const response = await setFlow(fastify, { sid: SID });

    assert.deepEqual(readCookies(response), [toSetCookie('oauthState', LINK_STATE), { name: 'oauthRedirect', ...CLEARED }]);
  });

  test('clears the target of an earlier attempt for a target it does not allow, instead of keeping it', async (t) => {
    const fastify = await buildApp(t);
    const targets = [...SECTION_TARGETS, ...UNSAFE_TARGETS.filter((target) => target !== undefined)];
    const responses = await Promise.all(targets.map((target) => setFlow(fastify, { target })));

    responses.forEach((response, index) => {
      const [state, redirect] = readCookies(response);

      assert.equal(state.value, LOGIN_STATE, String(targets[index]));
      assert.deepEqual(redirect, { name: 'oauthRedirect', ...CLEARED }, String(targets[index]));
    });
  });

  test('adds Secure to both over https, and lives as long as config.oauth.stateTtl', async (t) => {
    const fastify = await buildApp(t, { env: HTTPS_ENV, oauth: { stateTtl: '90s' } });
    const set = readCookies(await setFlow(fastify, { target: TARGET }));
    const cleared = readCookies(await setFlow(fastify, {}));

    assert.deepEqual(set.map(({ secure, maxAge }) => ({ secure, maxAge })), [{ secure: true, maxAge: 90 }, { secure: true, maxAge: 90 }]);
    assert.equal(cleared[1].secure, true);
  });

  test('requires the path of the callback, a state and a verifier in base64url, and the UUID of a session or null as sid, a code challenge of 43 characters in base64url or null, never both', () => {
    const refused = [
      { path: '' },
      { path: undefined },
      { state: `${STATE}.x` },
      { state: `${STATE}=` },
      { state: '' },
      { verifier: undefined },
      { verifier: 'a b' },
      { sid: 'not-a-uuid' },
      { sid: SID.toUpperCase() },
      { codeChallenge: NON_CANONICAL_CHALLENGE },
      { codeChallenge: CHALLENGE.slice(1) },
      { codeChallenge: `${CHALLENGE}A` },
      { codeChallenge: '' },
      { codeChallenge: CHALLENGE, sid: SID },
    ];

    refused.forEach((options) => {
      assert.throws(() => setFlowCookies({}, {
        path: CALLBACK_PATH,
        state: STATE,
        verifier: VERIFIER,
        ...options,
      }), { name: 'TypeError', message: SET_REFUSAL }, JSON.stringify(options));
    });
  });

  test('writes a native sign-in as state.verifier.native.<codeChallenge>, with its deep link in base64url as the target', async (t) => {
    const fastify = await buildApp(t, { env: NATIVE_ENV });
    const responses = await Promise.all(NATIVE_LINKS.map((target) => setFlow(fastify, { codeChallenge: CHALLENGE, target })));

    assert.deepEqual(responses.map((response) => readCookies(response)), NATIVE_LINKS.map((target) => [
      toSetCookie('oauthState', NATIVE_STATE),
      toSetCookie('oauthRedirect', encodeBase64Url(target)),
    ]));
  });

  test('requires as the target of a native sign-in a deep link of config.oauth.native, as it is written there, and none while the list is empty; takes as the target of a sign-in a path of the site alone', async (t) => {
    const fastify = await buildApp(t, { env: NATIVE_ENV });
    const targets = [undefined, null, TARGET, 'com.example.app:/other', 'Com.Example.App:/oauth', `${NATIVE_LINKS[1]}/`];
    const login = await setFlow(fastify, { target: NATIVE_LINKS[1] });

    function setNative(config, target) {
      return setFlowCookies({ server: { config } }, {
        path: CALLBACK_PATH,
        state: STATE,
        verifier: VERIFIER,
        codeChallenge: CHALLENGE,
        target,
      });
    }

    targets.forEach((target) => {
      assert.throws(() => setNative(NATIVE_CONFIG, target), { name: 'TypeError', message: NATIVE_TARGET_REFUSAL }, String(target));
    });
    assert.throws(() => setNative(createTestConfig(), NATIVE_LINKS[0]), { name: 'TypeError', message: NATIVE_TARGET_REFUSAL });
    assert.deepEqual(readCookies(login), [toSetCookie('oauthState', LOGIN_STATE), { name: 'oauthRedirect', ...CLEARED }]);
  });
});

describe('readFlowCookies', () => {
  test('reads back what setFlowCookies() wrote: a sign-in with its target and a link without one', async (t) => {
    const fastify = await buildApp(t);
    const [login, link] = await Promise.all([setFlow(fastify, { target: TARGET }), setFlow(fastify, { sid: SID })]);

    function toJar(response) {
      return Object.fromEntries(readCookies(response).filter((cookie) => cookie.maxAge > 0).map((cookie) => [cookie.name, cookie.value]));
    }

    assert.deepEqual(await readFlow(fastify, toJar(login)), {
      state: STATE,
      verifier: VERIFIER,
      sid: null,
      codeChallenge: null,
      target: TARGET,
    });
    assert.deepEqual(await readFlow(fastify, toJar(link)), {
      state: STATE,
      verifier: VERIFIER,
      sid: SID,
      codeChallenge: null,
      target: null,
    });
  });

  test('reads no flow from a state cookie that is not three parts of a sign-in or four of a link, exactly', async (t) => {
    const fastify = await buildApp(t);
    const values = [
      '',
      STATE,
      `${STATE}.${VERIFIER}`,
      `${STATE}.${VERIFIER}.login.${SID}`,
      `${STATE}.${VERIFIER}.login.`,
      `${STATE}.${VERIFIER}.link`,
      `${STATE}.${VERIFIER}.link.not-a-uuid`,
      `${STATE}.${VERIFIER}.link.${SID.toUpperCase()}`,
      `${STATE}.${VERIFIER}.link.${SID}.login`,
      `${STATE}.${VERIFIER}.LOGIN`,
      `${STATE}.${VERIFIER}.signup`,
      `.${VERIFIER}.login`,
      `${STATE}..login`,
      `${STATE}=.${VERIFIER}.login`,
      `${STATE}.${VERIFIER}+.login`,
      `${STATE} .${VERIFIER}.login`,
    ];
    const flows = await Promise.all(values.map((value) => readFlow(fastify, { oauthState: value })));

    assert.deepEqual(flows, values.map(() => null));
    assert.equal(await readFlow(fastify, { oauthRedirect: encodeBase64Url(TARGET) }), null);
    assert.equal(await readFlow(fastify, {}), null);
  });

  test('keeps the flow without a target when the target cookie does not decode or holds a target the flow does not allow', async (t) => {
    const fastify = await buildApp(t);
    const values = [
      'not base64url!',
      `${encodeBase64Url('/profile')}=`,
      encodeBase64Url(Buffer.from([0xff, 0xfe, 0x2f])),
      encodeBase64Url('/auth/logout'),
      encodeBase64Url('//evil.example.com'),
      encodeBase64Url('/.//evil.example.com'),
      '',
    ];
    const flows = await Promise.all(values.map((value) => readFlow(fastify, { oauthState: LOGIN_STATE, oauthRedirect: value })));

    flows.forEach((flow, index) => assert.deepEqual(flow, {
      state: STATE,
      verifier: VERIFIER,
      sid: null,
      codeChallenge: null,
      target: null,
    }, values[index]));
  });

  test('reads back what setFlowCookies() wrote for a native sign-in: its code challenge and its deep link', async (t) => {
    const fastify = await buildApp(t, { env: NATIVE_ENV });
    const flows = await Promise.all(NATIVE_LINKS.map((target) => readFlow(fastify, { oauthState: NATIVE_STATE, oauthRedirect: encodeBase64Url(target) })));

    assert.deepEqual(flows, NATIVE_LINKS.map((target) => ({
      state: STATE,
      verifier: VERIFIER,
      sid: null,
      codeChallenge: CHALLENGE,
      target,
    })));
  });

  test('reads no flow of a native sign-in whose deep link is missing, does not decode or is not listed, also while the list is empty: its code would have nowhere to go', async (t) => {
    const [fastify, offApp] = await Promise.all([buildApp(t, { env: NATIVE_ENV }), buildApp(t)]);
    const values = [
      '',
      'not base64url!',
      `${encodeBase64Url(NATIVE_LINKS[0])}=`,
      encodeBase64Url('com.example.app:/other'),
      encodeBase64Url('Com.Example.App:/oauth'),
      encodeBase64Url(TARGET),
    ];
    const flows = await Promise.all([
      readFlow(fastify, { oauthState: NATIVE_STATE }),
      ...values.map((value) => readFlow(fastify, { oauthState: NATIVE_STATE, oauthRedirect: value })),
      readFlow(offApp, { oauthState: NATIVE_STATE, oauthRedirect: encodeBase64Url(NATIVE_LINKS[0]) }),
    ]);

    assert.deepEqual(flows, flows.map(() => null));
  });

  test('reads no flow from a native state whose code challenge is not 43 characters of base64url in the spelling an encoder writes', async (t) => {
    const fastify = await buildApp(t, { env: NATIVE_ENV });
    const oauthRedirect = encodeBase64Url(NATIVE_LINKS[0]);
    const values = [
      `${STATE}.${VERIFIER}.native`,
      `${STATE}.${VERIFIER}.native.`,
      `${STATE}.${VERIFIER}.native.${NON_CANONICAL_CHALLENGE}`,
      `${STATE}.${VERIFIER}.native.${CHALLENGE.slice(1)}`,
      `${STATE}.${VERIFIER}.native.${CHALLENGE}A`,
      `${STATE}.${VERIFIER}.native.${SID}`,
      `${STATE}.${VERIFIER}.native.${CHALLENGE}.${SID}`,
      `${STATE}.${VERIFIER}.NATIVE.${CHALLENGE}`,
      `${STATE}.${VERIFIER}.link.${CHALLENGE}`,
      `${STATE}.${VERIFIER}.login.${CHALLENGE}`,
    ];
    const flows = await Promise.all(values.map((oauthState) => readFlow(fastify, { oauthState, oauthRedirect })));

    assert.deepEqual(flows, values.map(() => null));
  });
});

describe('setPostedNameCookie', () => {
  test('keeps the name for the GET of the callback as state.<JSON of the name in base64url>, without its null parts, out of reach of scripts, on the path of the callback alone, for stateTtl', async (t) => {
    const fastify = await buildApp(t);
    const names = [POSTED_NAME, FIRST_NAME_ONLY, { firstName: null, lastName: 'Kovalenko' }];
    const responses = await Promise.all(names.map((name) => setName(fastify, { name })));

    assert.deepEqual(responses.map((response) => response.json()), names.map(() => ({ result: true })));
    assert.deepEqual(responses.map((response) => readCookies(response)), [
      [toSetCookie('oauthUser', toNameCookie(STATE, POSTED_NAME))],
      [toSetCookie('oauthUser', toNameCookie(STATE, { firstName: 'Anna' }))],
      [toSetCookie('oauthUser', toNameCookie(STATE, { lastName: 'Kovalenko' }))],
    ]);
  });

  test('adds Secure over https, and lives as long as config.oauth.stateTtl', async (t) => {
    const fastify = await buildApp(t, { env: HTTPS_ENV, oauth: { stateTtl: '90s' } });
    const [cookie] = readCookies(await setName(fastify, { name: POSTED_NAME }));

    assert.deepEqual({ secure: cookie.secure, maxAge: cookie.maxAge }, { secure: true, maxAge: 90 });
  });

  test('sets nothing and gives false for a POST without a name or with a name of no part, and for one with a state that is not base64url, which no flow has', async (t) => {
    const fastify = await buildApp(t);
    const bodies = [
      { name: null },
      { name: { firstName: null, lastName: null } },
      { name: {} },
      ...[undefined, null, '', `${STATE}=`, `${STATE}.${VERIFIER}`, 'a b', 42].map((state) => ({ state, name: POSTED_NAME })),
    ];
    const responses = await Promise.all(bodies.map((body) => setName(fastify, body)));

    responses.forEach((response, index) => {
      assert.deepEqual(response.json(), { result: false }, JSON.stringify(bodies[index]));
      assert.deepEqual(readCookies(response), [], JSON.stringify(bodies[index]));
    });
  });

  test('requires the path of the callback, and as the name the object readFormName() gave or null', () => {
    const refused = [
      { path: '' },
      { path: undefined },
      { path: 42 },
      { path: '', name: null },
      { name: undefined },
      { name: 'Anna Kovalenko' },
      { name: ['Anna', 'Kovalenko'] },
      { name: new Map(Object.entries(POSTED_NAME)) },
      { name: 42 },
    ];

    refused.forEach((options) => {
      assert.throws(() => setPostedNameCookie({}, {
        path: CALLBACK_PATH,
        state: STATE,
        name: POSTED_NAME,
        ...options,
      }), { name: 'TypeError', message: NAME_REFUSAL }, JSON.stringify(options));
    });
    assert.throws(() => setPostedNameCookie({}), { name: 'TypeError', message: NAME_REFUSAL });
  });
});

describe('takeFlowCookies', () => {
  test('gives the flow and clears both cookies on the path of the callback, so that it is read once', async (t) => {
    const fastify = await buildApp(t);
    const response = await takeFlow(fastify, { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) });

    assert.deepEqual(response.json().flow, {
      state: STATE,
      verifier: VERIFIER,
      sid: SID,
      codeChallenge: null,
      target: TARGET,
      postedName: null,
    });
    assert.deepEqual(readCookies(response), [{ name: 'oauthState', ...CLEARED }, { name: 'oauthRedirect', ...CLEARED }]);
  });

  test('clears both also for a flow that does not parse and for a request without one', async (t) => {
    const fastify = await buildApp(t);
    const responses = await Promise.all([
      takeFlow(fastify, { oauthState: 'forged', oauthRedirect: encodeBase64Url(TARGET) }),
      takeFlow(fastify),
    ]);

    responses.forEach((response) => {
      assert.equal(response.json().flow, null);
      assert.deepEqual(readCookies(response), [{ name: 'oauthState', ...CLEARED }, { name: 'oauthRedirect', ...CLEARED }]);
    });
  });

  test('gives beside the flow the name posted for its own state, as setPostedNameCookie() wrote it, its first and last name alone with null for a part it lacks, and clears the name cookie with the flow cookies', async (t) => {
    const fastify = await buildApp(t);
    const [{ value }] = readCookies(await setName(fastify, { name: FIRST_NAME_ONLY }));
    const responses = await Promise.all([
      takeFlow(fastify, { oauthState: LOGIN_STATE, oauthUser: value }),
      takeFlow(fastify, {
        oauthState: LINK_STATE,
        oauthRedirect: encodeBase64Url(TARGET),
        oauthUser: toNameCookie(STATE, { ...POSTED_NAME, email: 'anna@example.com' }),
      }),
    ]);

    assert.deepEqual(responses.map((response) => response.json().flow), [
      {
        state: STATE,
        verifier: VERIFIER,
        sid: null,
        codeChallenge: null,
        target: null,
        postedName: FIRST_NAME_ONLY,
      },
      {
        state: STATE,
        verifier: VERIFIER,
        sid: SID,
        codeChallenge: null,
        target: TARGET,
        postedName: POSTED_NAME,
      },
    ]);
    responses.forEach((response) => {
      assert.deepEqual(readCookies(response), [{ name: 'oauthState', ...CLEARED }, { name: 'oauthRedirect', ...CLEARED }, { name: 'oauthUser', ...CLEARED }]);
    });
  });

  test('gives a null name for a name cookie bound to the state of another flow, and for one that does not parse: no dot or two, an empty state, a name that is empty, not base64url, not JSON or no JSON object; clears it all the same', async (t) => {
    const fastify = await buildApp(t);
    const encodedName = encodeBase64Url(JSON.stringify(POSTED_NAME));
    const values = [
      toNameCookie(OTHER_STATE, POSTED_NAME),
      STATE,
      encodedName,
      `${toNameCookie(STATE, POSTED_NAME)}.${STATE}`,
      `.${encodedName}`,
      `${STATE}.`,
      `${STATE}.not base64url!`,
      `${toNameCookie(STATE, POSTED_NAME)}=`,
      `${STATE}.${encodeBase64Url('not json')}`,
      `${STATE}.${encodeBase64Url(Buffer.from([0xff, 0xfe, 0x7b]))}`,
      `${STATE}.${encodeBase64Url(JSON.stringify(['Anna', 'Kovalenko']))}`,
      `${STATE}.${encodeBase64Url(JSON.stringify('Anna'))}`,
      `${STATE}.${encodeBase64Url(JSON.stringify(null))}`,
      '',
    ];
    const responses = await Promise.all(values.map((oauthUser) => takeFlow(fastify, { oauthState: LOGIN_STATE, oauthUser })));

    responses.forEach((response, index) => {
      assert.deepEqual(response.json().flow, {
        state: STATE,
        verifier: VERIFIER,
        sid: null,
        codeChallenge: null,
        target: null,
        postedName: null,
      }, JSON.stringify(values[index]));
      assert.deepEqual(readCookies(response).map((cookie) => cookie.name), ['oauthState', 'oauthRedirect', 'oauthUser'], JSON.stringify(values[index]));
    });
  });

  test('clears the name cookie only when the request carries one: a provider that does not post its answer never sets it', async (t) => {
    const fastify = await buildApp(t);
    const [without, withName] = await Promise.all([
      takeFlow(fastify, { oauthState: LOGIN_STATE }),
      takeFlow(fastify, { oauthState: LOGIN_STATE, oauthUser: toNameCookie(STATE, POSTED_NAME) }),
    ]);

    assert.deepEqual([without, withName].map((response) => readCookies(response).map((cookie) => cookie.name)), [
      ['oauthState', 'oauthRedirect'],
      ['oauthState', 'oauthRedirect', 'oauthUser'],
    ]);
    assert.equal(without.json().flow.postedName, null);
  });

  test('gives no flow for a request without flow cookies that parse, whatever name cookie it carries, and clears that cookie', async (t) => {
    const fastify = await buildApp(t);
    const oauthUser = toNameCookie(STATE, POSTED_NAME);
    const responses = await Promise.all([
      takeFlow(fastify, { oauthUser }),
      takeFlow(fastify, { oauthState: STATE, oauthUser }),
      takeFlow(fastify, { oauthState: 'forged', oauthRedirect: encodeBase64Url(TARGET), oauthUser }),
    ]);

    responses.forEach((response) => {
      assert.equal(response.json().flow, null);
      assert.deepEqual(readCookies(response), [{ name: 'oauthState', ...CLEARED }, { name: 'oauthRedirect', ...CLEARED }, { name: 'oauthUser', ...CLEARED }]);
    });
  });

  test('requires the path of the callback', () => {
    [undefined, ''].forEach((path) => {
      assert.throws(() => takeFlowCookies({}, {}, { path }), { name: 'TypeError', message: /^takeFlowCookies\(request, reply, \{ path \}\) requires/ });
    });
  });
});

describe('isAllowedTarget', () => {
  const config = createTestConfig();

  test('takes a safe path of the site outside the pages of signing in and out', () => {
    ALLOWED_TARGETS.forEach((target) => assert.equal(isAllowedTarget(target, config), true, target));
  });

  test('refuses the sign-in section and every path under it, in any case and with any of its letters escaped', () => {
    SECTION_TARGETS.forEach((target) => assert.equal(isAllowedTarget(target, config), false, target));
  });

  test('refuses what isSafeRedirectPath() refuses, "/.//evil.example.com" among them, and a path whose escapes do not decode', () => {
    UNSAFE_TARGETS.forEach((target) => assert.equal(isAllowedTarget(target, config), false, String(target)));
  });

  test('reads the section from the config, also one written with a trailing slash', () => {
    const accountConfig = createTestConfig({ oauth: { signInSection: '/account/' } });

    ['/account', '/account/', '/account/login', '/ACCOUNT'].forEach((target) => assert.equal(isAllowedTarget(target, accountConfig), false, target));
    ['/auth/logout', '/accounts', '/'].forEach((target) => assert.equal(isAllowedTarget(target, accountConfig), true, target));
  });
});

describe('toSuccessLocation', () => {
  const config = createTestConfig();

  test('sends the browser to the target on the host of the app, or to successPath without one', () => {
    assert.equal(toSuccessLocation(config), 'https://app.test/');
    assert.equal(toSuccessLocation(config, { target: TARGET }), `https://app.test${TARGET}`);
    assert.equal(toSuccessLocation(createTestConfig({ oauth: { successPath: '/home' } }), {}), 'https://app.test/home');
  });

  test('adds linked=<id> to the query of a link, before the fragment and in place of one the target had', () => {
    assert.equal(toSuccessLocation(config, { linkedProviderId: 'mock' }), 'https://app.test/?linked=mock');
    assert.equal(toSuccessLocation(config, { target: TARGET, linkedProviderId: 'mock' }), 'https://app.test/settings?tab=accounts&linked=mock#list');
    assert.equal(toSuccessLocation(config, { target: '/settings?linked=old', linkedProviderId: 'mock' }), 'https://app.test/settings?linked=mock');
  });

  test('sends the browser to the frontend of APP_SITE_HOST: to successPath, to the target, and with linked=<id> for a link', () => {
    assert.equal(toSuccessLocation(SITE_CONFIG), 'https://www.app.test/');
    assert.equal(toSuccessLocation(SITE_CONFIG, { target: TARGET }), `https://www.app.test${TARGET}`);
    assert.equal(toSuccessLocation(SITE_CONFIG, { target: TARGET, linkedProviderId: 'mock' }), 'https://www.app.test/settings?tab=accounts&linked=mock#list');
  });

  test('requires a target isAllowedTarget() takes, or null, and the id of the linked provider or null', () => {
    [{ target: '/auth/logout' }, { target: '//evil.example.com' }, { linkedProviderId: '' }, { linkedProviderId: 42 }].forEach((options) => {
      assert.throws(() => toSuccessLocation(config, options), { name: 'TypeError', message: /^toSuccessLocation\(config, \{ target, linkedProviderId \}\) requires/ }, JSON.stringify(options));
    });
  });
});

describe('toNativeLocation', () => {
  test('hands the code to the deep link as code=<code>, a link of a reverse-domain scheme and one of https alike', () => {
    assert.deepEqual(NATIVE_LINKS.map((target) => toNativeLocation(NATIVE_CONFIG, { target, code: CHALLENGE })), [
      `com.example.app:/oauth?code=${CHALLENGE}`,
      `https://link.example.com/native?code=${CHALLENGE}`,
    ]);
  });

  test('requires a deep link of config.oauth.native as it is written there, none while the list is empty, and the code', () => {
    const refused = [
      { target: 'com.example.app:/other', code: CHALLENGE },
      { target: 'Com.Example.App:/oauth', code: CHALLENGE },
      { target: TARGET, code: CHALLENGE },
      { target: NATIVE_LINKS[0], code: '' },
      { target: NATIVE_LINKS[0] },
      {},
    ];

    refused.forEach((options) => {
      assert.throws(() => toNativeLocation(NATIVE_CONFIG, options), { name: 'TypeError', message: NATIVE_LOCATION_REFUSAL }, JSON.stringify(options));
    });
    assert.throws(() => toNativeLocation(createTestConfig(), { target: NATIVE_LINKS[0], code: CHALLENGE }), { name: 'TypeError', message: NATIVE_LOCATION_REFUSAL });
  });
});

describe('isNativeTarget', () => {
  test('takes a deep link of config.oauth.native exactly as it is written there, and nothing while the list is empty', () => {
    const others = ['com.example.app:/other', 'Com.Example.App:/oauth', `${NATIVE_LINKS[1]}/`, TARGET, '', null, undefined, 42, [NATIVE_LINKS[0]], { toString: () => NATIVE_LINKS[0] }];

    NATIVE_LINKS.forEach((target) => assert.equal(isNativeTarget(target, NATIVE_CONFIG), true, target));
    others.forEach((target) => assert.equal(isNativeTarget(target, NATIVE_CONFIG), false, String(target)));
    NATIVE_LINKS.forEach((target) => assert.equal(isNativeTarget(target, createTestConfig()), false, target));
  });
});

describe('toFailureLocation', () => {
  const config = createTestConfig();

  test('sends a failed sign-in to failurePath with authError=<code>, whatever target its flow had', () => {
    const requests = [
      toRequest(config),
      toRequest(config, { cookies: { oauthState: LOGIN_STATE, oauthRedirect: encodeBase64Url(TARGET) } }),
      toRequest(config, { cookies: { oauthState: 'forged' } }),
      toRequest(config, { query: { link: false, redirect: TARGET } }),
    ];

    requests.forEach((request) => {
      assert.equal(toFailureLocation('AUTHENTICATION_ERROR', request), 'https://app.test/auth/login?authError=AUTHENTICATION_ERROR');
    });
  });

  test('tells the failure of a link on the page it started from, by the flow cookies of the callback', () => {
    const withTarget = toRequest(config, { cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) } });
    const withoutTarget = toRequest(config, { cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url('/auth/logout') } });

    assert.equal(toFailureLocation('IDENTITY_TAKEN', withTarget), 'https://app.test/settings?tab=accounts&authError=IDENTITY_TAKEN#list');
    assert.equal(toFailureLocation('IDENTITY_TAKEN', withoutTarget), 'https://app.test/?authError=IDENTITY_TAKEN');
  });

  test('tells the failure of a link on the page it started from, by the query of the start, which its schema has made a boolean', () => {
    const cases = [
      [{ link: true, redirect: '/settings' }, 'https://app.test/settings?authError=AUTHENTICATION_ERROR'],
      [{ link: true, redirect: '/auth/logout' }, 'https://app.test/?authError=AUTHENTICATION_ERROR'],
      [{ link: true }, 'https://app.test/?authError=AUTHENTICATION_ERROR'],
      [{ link: 'true', redirect: '/settings' }, 'https://app.test/auth/login?authError=AUTHENTICATION_ERROR'],
    ];

    cases.forEach(([query, location]) => assert.equal(toFailureLocation('AUTHENTICATION_ERROR', toRequest(config, { query })), location, JSON.stringify(query)));
  });

  test('tells the failure on the frontend of APP_SITE_HOST: of a sign-in on failurePath, of a link on the page it started from, by its flow cookies or by the query of its start', () => {
    const cases = [
      [{}, 'https://www.app.test/auth/login?authError=AUTHENTICATION_ERROR'],
      [{ cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) } }, 'https://www.app.test/settings?tab=accounts&authError=AUTHENTICATION_ERROR#list'],
      [{ query: { link: true, redirect: '/settings' } }, 'https://www.app.test/settings?authError=AUTHENTICATION_ERROR'],
    ];

    cases.forEach(([request, location]) => assert.equal(toFailureLocation('AUTHENTICATION_ERROR', toRequest(SITE_CONFIG, request)), location, JSON.stringify(request)));
  });

  test('tells the failure of a native sign-in at its deep link: at the callback by its flow cookies, at the start by a listed redirectUri of its query, beside anything the schema of the start refuses', () => {
    const cases = [
      [{ cookies: { oauthState: NATIVE_STATE, oauthRedirect: encodeBase64Url(NATIVE_LINKS[1]) } }, NATIVE_LINKS[1]],
      [{ query: { codeChallenge: CHALLENGE, redirectUri: NATIVE_LINKS[0] } }, NATIVE_LINKS[0]],
      [{ query: { redirectUri: NATIVE_LINKS[0] } }, NATIVE_LINKS[0]],
      [{ query: { codeChallenge: NON_CANONICAL_CHALLENGE, redirectUri: NATIVE_LINKS[1] } }, NATIVE_LINKS[1]],
      [{ query: { redirectUri: NATIVE_LINKS[0], link: true, redirect: '/settings' } }, NATIVE_LINKS[0]],
    ];

    cases.forEach(([request, target]) => {
      assert.equal(toFailureLocation('VALIDATION_ERROR', toRequest(NATIVE_CONFIG, request)), `${target}?authError=VALIDATION_ERROR`, JSON.stringify(request));
    });
  });

  test('tells the failure on the pages of the site for a redirectUri that is not listed or no text, which it never throws on, and for a native flow whose deep link is not listed', () => {
    const failurePage = 'http://app.test/auth/login?authError=VALIDATION_ERROR';
    const cases = [
      [NATIVE_CONFIG, { query: { redirectUri: 'com.example.app:/other' } }, failurePage],
      [NATIVE_CONFIG, { query: { redirectUri: NATIVE_LINKS } }, failurePage],
      [NATIVE_CONFIG, { query: { redirectUri: 42 } }, failurePage],
      [NATIVE_CONFIG, { query: { redirectUri: { toString: () => NATIVE_LINKS[0] } } }, failurePage],
      [NATIVE_CONFIG, { query: { redirectUri: 'Com.Example.App:/oauth', link: true, redirect: '/settings' } }, 'http://app.test/settings?authError=VALIDATION_ERROR'],
      [NATIVE_CONFIG, { cookies: { oauthState: NATIVE_STATE, oauthRedirect: encodeBase64Url('com.example.app:/other') } }, failurePage],
      [NATIVE_CONFIG, { cookies: { oauthState: LOGIN_STATE }, query: { redirectUri: NATIVE_LINKS[0] } }, failurePage],
      [config, { query: { redirectUri: NATIVE_LINKS[0] } }, 'https://app.test/auth/login?authError=VALIDATION_ERROR'],
    ];

    cases.forEach(([ownConfig, request, location]) => {
      assert.equal(toFailureLocation('VALIDATION_ERROR', toRequest(ownConfig, request)), location, JSON.stringify(request));
    });
    assert.equal(toFailureLocation('VALIDATION_ERROR', { server: { config: NATIVE_CONFIG }, headers: {} }), failurePage);
  });

  test('is the failureLocation the error handler answers a start and a callback with: a 302, with the flow cookies the callback took cleared', async (t) => {
    const fastify = await buildApp(t);
    const callback = await fastify.inject({ url: '/callback', cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) } });
    const starts = await Promise.all(['/start?link=true&redirect=/settings', '/start?redirect=/settings'].map((url) => fastify.inject(url)));

    assert.equal(callback.statusCode, 302);
    assert.equal(callback.headers.location, 'http://app.test/settings?tab=accounts&authError=IDENTITY_TAKEN#list');
    assert.equal(callback.headers['cache-control'], 'no-store');
    assert.deepEqual(readCookies(callback), [{ name: 'oauthState', ...CLEARED }, { name: 'oauthRedirect', ...CLEARED }]);
    assert.deepEqual(starts.map((response) => [response.statusCode, response.headers.location]), [
      [302, 'http://app.test/settings?authError=AUTHENTICATION_ERROR'],
      [302, 'http://app.test/auth/login?authError=AUTHENTICATION_ERROR'],
    ]);
  });
});

describe('toCallbackLocation', () => {
  const config = createTestConfig();
  const httpConfig = createTestConfig({ env: HTTP_ENV });

  test('sends the browser to the path on the host of the app, over its protocol, with the parameters given', () => {
    assert.equal(toCallbackLocation(config, CALLBACK_PATH, { code: 'abc', state: STATE }), `https://app.test${CALLBACK_PATH}?code=abc&state=${STATE}`);
    assert.equal(toCallbackLocation(httpConfig, CALLBACK_PATH, { state: STATE, error: 'access_denied' }), `http://app.test${CALLBACK_PATH}?state=${STATE}&error=access_denied`);
  });

  test('stays on the host of the API beside the frontend of APP_SITE_HOST: the flow cookies the GET reads live there alone', () => {
    assert.equal(toCallbackLocation(SITE_CONFIG, CALLBACK_PATH, { code: 'abc', state: STATE }), `https://app.test${CALLBACK_PATH}?code=abc&state=${STATE}`);
  });

  test('leaves out a parameter that is undefined or null, as a field the form left out, and the query once none is left', () => {
    assert.equal(toCallbackLocation(config, CALLBACK_PATH, { code: 'abc', state: undefined, error: null }), `https://app.test${CALLBACK_PATH}?code=abc`);
    [{ code: undefined, state: null }, {}].forEach((params) => {
      assert.equal(toCallbackLocation(config, CALLBACK_PATH, params), `https://app.test${CALLBACK_PATH}`, JSON.stringify(params));
    });
  });

  test('encodes each value for the query: none adds a parameter of its own or ends the query', () => {
    const params = { error: 'a b&state=forged', state: 'é#top' };
    const location = toCallbackLocation(config, CALLBACK_PATH, params);

    assert.equal(location, `https://app.test${CALLBACK_PATH}?error=a+b%26state%3Dforged&state=%C3%A9%23top`);
    assert.deepEqual(Object.fromEntries(new URL(location).searchParams), params);
  });

  test('requires the path of the callback and an object of its parameters', () => {
    const refused = [
      { path: '', params: {} },
      { path: undefined, params: {} },
      { path: 42, params: {} },
      { path: CALLBACK_PATH, params: null },
      { path: CALLBACK_PATH, params: undefined },
      { path: CALLBACK_PATH, params: ['code'] },
      { path: CALLBACK_PATH, params: 'code=abc' },
      { path: CALLBACK_PATH, params: new URLSearchParams({ code: 'abc' }) },
    ];

    refused.forEach(({ path, params }) => {
      assert.throws(() => toCallbackLocation(config, path, params), { name: 'TypeError', message: CALLBACK_REFUSAL }, JSON.stringify({ path, params }));
    });
  });

  test('refuses a path that does not start with one slash: joined to the address of the app, it names another host, or another host to a browser', () => {
    ['@evil.example.com', '.evil.example.com', 'callback', `//evil.example.com${CALLBACK_PATH}`].forEach((path) => {
      assert.throws(() => toCallbackLocation(config, path, {}), { name: 'TypeError', message: CALLBACK_REFUSAL }, path);
    });
  });
});

describe('toFormFailureLocation', () => {
  const config = createTestConfig();

  test('sends a failed POST of a callback on to the GET of its route with error=<code> alone, whatever its form, its query and its flow cookies', () => {
    const request = {
      ...toRequest(config, {
        cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) },
        query: { code: 'abc', state: STATE },
      }),
      routeOptions: { url: CALLBACK_PATH },
      body: { code: 'abc', state: STATE, user: JSON.stringify({ name: POSTED_NAME }) },
    };

    assert.equal(toFormFailureLocation('ORIGIN_ERROR', request), `https://app.test${CALLBACK_PATH}?error=ORIGIN_ERROR`);
  });

  test('stays on the host of the API beside the frontend of APP_SITE_HOST: the GET it sends the POST on to reads the flow cookies there', () => {
    const request = { ...toRequest(SITE_CONFIG), routeOptions: { url: CALLBACK_PATH } };

    assert.equal(toFormFailureLocation('ORIGIN_ERROR', request), `https://app.test${CALLBACK_PATH}?error=ORIGIN_ERROR`);
  });

  test('is the failureLocation the error handler answers the POST of a callback with: a 302 to the GET of its route, the flow cookies left for that GET', async (t) => {
    const fastify = await buildApp(t);
    const response = await fastify.inject({ method: 'POST', url: '/callback', cookies: { oauthState: LINK_STATE, oauthRedirect: encodeBase64Url(TARGET) } });

    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, 'http://app.test/callback?error=VALIDATION_ERROR');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(readCookies(response), []);
  });
});
