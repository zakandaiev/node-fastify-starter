import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import { keyBy } from '#utils/array.js';
import { convertStringToSeconds, nowUtc, toUnixSeconds } from '#utils/date.js';
import { decodeBase64Url, decodeFormValue, encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { toMimeEssence } from '#utils/mime.js';
import { freezeDeep, pick } from '#utils/object.js';
import { randomToken } from '#utils/random.js';
import {
  isArray,
  isNonEmptyString,
  isString,
  parseJsonObject,
} from '#utils/type.js';
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';

const LOOPBACK = '127.0.0.1';
const ORIGIN_HEADER = 'origin';
const AUTHORIZE_PATH = '/authorize';
const TOKEN_PATH = '/token';
const REVOKE_PATH = '/revoke';

const AUTH_ROUTES_PATH = '/v1/auth';

const ID_TOKEN_TTL = '10m';
const ACCESS_TOKEN_TTL = '1h';
const SUBJECT_BYTES = 16;
const TOKEN_TYPE = 'Bearer';
const ID_TOKEN_HEADER = Object.freeze({ alg: 'RS256', typ: 'JWT', kid: 'mock' });
const JWT_SEPARATOR = '.';
const JWT_PART_COUNT = 3;

const SIGNATURE = encodeBase64Url('mock-signature');

const TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const BASIC_REGEXP = /^Basic +(\S+)$/i;
const BASIC_SEPARATOR = ':';
const BASE64 = 'base64';
const UTF8 = 'utf8';

// RFC 7636 §4.1: what a verifier may be made of, and how long.
const VERIFIER_REGEXP = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_ENCODING = 'base64url';

const RESPONSE_TYPE = 'code';
const CHALLENGE_METHOD = 'S256';
const GRANT_TYPE = 'authorization_code';
const OPENID_SCOPE = 'openid';
const SCOPE_SEPARATOR = ' ';
const LINK_VALUE = 'true';

const SECRET_ALGORITHM = 'ES256';
const SECRET_DIGEST = 'sha256';
const SECRET_SIGNATURE_ENCODING = 'ieee-p1363';
const PEM_KEY = Object.freeze({ format: 'pem', type: 'pkcs8' });

const OAUTH_ERROR = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  INVALID_CLIENT: 'invalid_client',
  INVALID_GRANT: 'invalid_grant',
  UNSUPPORTED_GRANT_TYPE: 'unsupported_grant_type',
});

export const REFUSAL_DESCRIPTION = 'The mock provider refused this request of the test';

const SIGNING_KEY_PAIR = generateKeyPairSync('ec', { namedCurve: 'P-256' });

export const APPLE_SIGNING = freezeDeep({
  teamId: 'TEAM000001',
  keyId: 'KEY0000001',
  privateKey: encodeBase64Url(SIGNING_KEY_PAIR.privateKey.export(PEM_KEY)),
});

export const APPLE_SERVICES_ID = 'com.example.web';

const MOCK_FIELDS = freezeDeep({
  id: 'mock',
  name: 'Mock',
  scope: 'openid email profile',
  authorizationParams: {},
  clientAuthentication: CLIENT_AUTHENTICATION.POST,
  claims: {
    subject: 'sub',
    email: 'email',
    isEmailVerified: 'email_verified',
    firstName: ['given_name', 'name'],
    lastName: 'family_name',
  },
  clientId: 'mock-client',
  clientSecret: 'mock-secret',
});

function toAppleFields(url) {
  return {
    id: 'apple',
    name: 'Apple',
    scope: 'name email',
    isOpenidOmitted: true,
    responseMode: RESPONSE_MODE.FORM_POST,
    isPkceSupported: false,
    clientSecretJwt: { audience: url, ttl: '1h' },
    claims: { subject: 'sub', email: 'email', isEmailVerified: 'email_verified' },
    formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },
    revocationUrl: `${url}${REVOKE_PATH}`,
    clientId: APPLE_SERVICES_ID,
    clientSecret: null,
    ...APPLE_SIGNING,
  };
}

function refuse(status, error) {
  return { status, body: { error, error_description: REFUSAL_DESCRIPTION } };
}

function toBodyText(body) {
  if (body === undefined) {
    return '';
  }

  return isString(body)
    ? body
    : JSON.stringify(body);
}

function writeAnswer(response, {
  status = HTTP_STATUS.OK,
  body,
  headers = {},
  isHanging = false,
}) {
  if (isHanging) {
    return false;
  }

  const contentType = isString(body)
    ? TEXT_CONTENT_TYPE
    : MEDIA_TYPE.JSON_UTF8;

  response.writeHead(status, { [HEADER.CONTENT_TYPE]: contentType, ...headers });
  response.end(toBodyText(body));

  return true;
}

// RFC 6749 §2.3.1: the id and the secret are form-encoded before they are joined.
function readBasicCredentials(authorization) {
  const [, encoded] = BASIC_REGEXP.exec(authorization ?? '') ?? [];
  const pair = encoded === undefined
    ? ''
    : Buffer.from(encoded, BASE64).toString(UTF8);
  const separatorAt = pair.indexOf(BASIC_SEPARATOR);

  return separatorAt === -1
    ? null
    : { clientId: decodeFormValue(pair.slice(0, separatorAt)), clientSecret: decodeFormValue(pair.slice(separatorAt + 1)) };
}

function isSignedSecret(record) {
  return record.clientSecretJwt !== undefined;
}

function readJwtPart(part) {
  const bytes = decodeBase64Url(part);

  return bytes === null
    ? null
    : parseJsonObject(bytes.toString(UTF8));
}

// As Apple checks a client secret.
function isClientSecretValid(record, clientId, secret) {
  const parts = isString(secret)
    ? secret.split(JWT_SEPARATOR)
    : [];

  if (parts.length !== JWT_PART_COUNT) {
    return false;
  }

  const [header, claims] = parts.slice(0, 2).map((part) => readJwtPart(part));
  const signature = decodeBase64Url(parts[2]);
  const publicKey = createPublicKey(createPrivateKey(decodeBase64Url(record.privateKey).toString(UTF8)));
  const input = Buffer.from(parts.slice(0, 2).join(JWT_SEPARATOR));
  const now = toUnixSeconds(nowUtc());

  return header !== null
    && claims !== null
    && signature !== null
    && verify(SECRET_DIGEST, input, { key: publicKey, dsaEncoding: SECRET_SIGNATURE_ENCODING }, signature)
    && header.alg === SECRET_ALGORITHM
    && header.kid === record.keyId
    && claims.iss === record.teamId
    && claims.sub === clientId
    && claims.aud === record.clientSecretJwt.audience
    && claims.iat <= now
    && claims.exp > now;
}

// One way of client authentication per request, the one of the record (RFC 6749 §2.3).
function isClientAuthenticated(record, { headers, form }) {
  if (isSignedSecret(record)) {
    return headers[HEADER.AUTHORIZATION] === undefined
      && isNonEmptyString(form.client_id)
      && isClientSecretValid(record, form.client_id, form.client_secret);
  }

  if (record.clientAuthentication === CLIENT_AUTHENTICATION.BASIC) {
    const credentials = readBasicCredentials(headers[HEADER.AUTHORIZATION]);

    return form.client_secret === undefined
      && credentials?.clientId === record.clientId
      && credentials?.clientSecret === record.clientSecret;
  }

  return headers[HEADER.AUTHORIZATION] === undefined
    && form.client_id === record.clientId
    && form.client_secret === record.clientSecret;
}

function isBindingValid(grant, form) {
  if (grant.challenge === null) {
    return form.code_verifier === undefined;
  }

  return VERIFIER_REGEXP.test(form.code_verifier ?? '') && sha256(form.code_verifier, CHALLENGE_ENCODING) === grant.challenge;
}

function isGrantValid(grant, { form }) {
  const isRedirectValid = grant?.redirectUri === null
    ? form.redirect_uri === undefined
    : form.redirect_uri === grant?.redirectUri;

  return grant !== undefined
    && !grant.isUsed
    && isRedirectValid
    && (form.client_id === undefined || form.client_id === grant.clientId)
    && isBindingValid(grant, form);
}

function isForm(received) {
  return toMimeEssence(received.headers[HEADER.CONTENT_TYPE] ?? '') === MEDIA_TYPE.FORM_URLENCODED;
}

// Apple answers 400 for a client it does not know, as for any other refusal.
function refuseClient(record) {
  return refuse(isSignedSecret(record) ? HTTP_STATUS.BAD_REQUEST : HTTP_STATUS.UNAUTHORIZED, OAUTH_ERROR.INVALID_CLIENT);
}

function findRefusal(mock, received) {
  if (!isForm(received)) {
    return refuse(HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.INVALID_REQUEST);
  }

  if (!isClientAuthenticated(mock.record, received)) {
    return refuseClient(mock.record);
  }

  if (received.form.grant_type !== GRANT_TYPE) {
    return refuse(HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.UNSUPPORTED_GRANT_TYPE);
  }

  return isGrantValid(mock.grants.get(received.form.code), received)
    ? null
    : refuse(HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.INVALID_GRANT);
}

function createIdToken(mock, claims = {}, { clientId = mock.record.clientId, nonce = null } = {}) {
  const issuedAt = toUnixSeconds(nowUtc());
  const payload = {
    iss: mock.url,
    aud: clientId,
    sub: randomToken(SUBJECT_BYTES),
    iat: issuedAt,
    exp: issuedAt + convertStringToSeconds(ID_TOKEN_TTL),
    ...(nonce === null ? {} : { nonce }),
    ...claims,
  };

  return [...[ID_TOKEN_HEADER, payload].map((part) => encodeBase64Url(JSON.stringify(part))), SIGNATURE].join(JWT_SEPARATOR);
}

function issueRefreshToken(mock, grant) {
  if (mock.record.revocationUrl === undefined) {
    return {};
  }

  const token = randomToken();

  mock.refreshTokens.set(token, grant.clientId);

  return { refresh_token: token };
}

function answerToken(mock, received) {
  const refusal = findRefusal(mock, received);

  if (refusal !== null) {
    return refusal;
  }

  const grant = mock.grants.get(received.form.code);

  grant.isUsed = true;

  return grant.answer ?? {
    status: HTTP_STATUS.OK,
    body: {
      id_token: createIdToken(mock, grant.claims, grant),
      token_type: TOKEN_TYPE,
      access_token: randomToken(),
      expires_in: convertStringToSeconds(ACCESS_TOKEN_TTL),
      ...issueRefreshToken(mock, grant),
    },
  };
}

// RFC 7009 as Apple answers it: 200 with no body for a token revoked and for one that was not valid any more.
function answerRevoke(mock, received) {
  if (!isForm(received) || !isNonEmptyString(received.form.token)) {
    return refuse(HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.INVALID_REQUEST);
  }

  if (!isClientAuthenticated(mock.record, received)) {
    return refuseClient(mock.record);
  }

  const { token, client_id: clientId } = received.form;
  const issuedTo = mock.refreshTokens.get(token);

  if (issuedTo !== undefined && issuedTo !== clientId) {
    return refuse(HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.INVALID_GRANT);
  }

  mock.refreshTokens.delete(token);
  mock.revoked.push({ token, clientId });

  return mock.revokeAnswer ?? { status: HTTP_STATUS.OK, body: '' };
}

function answerRequest(mock, received) {
  if (received.method === HTTP_METHOD.POST && received.path === TOKEN_PATH) {
    return answerToken(mock, received);
  }

  return received.method === HTTP_METHOD.POST && received.path === REVOKE_PATH
    ? answerRevoke(mock, received)
    : { status: HTTP_STATUS.NOT_FOUND, body: { error: OAUTH_ERROR.INVALID_REQUEST } };
}

function handleRequests(mock) {
  function handleRequest(request, response) {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString(UTF8);
      const received = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        body,
        form: Object.fromEntries(new URLSearchParams(body)),
      };

      mock.requests.push(received);
      writeAnswer(response, answerRequest(mock, received));
    });
  }

  return handleRequest;
}

async function listen(t, handleRequest) {
  const sockets = new Set();
  const server = http.createServer(handleRequest);

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });

  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  return `http://${LOOPBACK}:${server.address().port}`;
}

function issueCode(mock, {
  claims = {},
  challenge = null,
  nonce = null,
  redirectUri = null,
  clientId = mock.record.clientId,
  answer = null,
} = {}) {
  const code = randomToken();

  mock.grants.set(code, {
    claims,
    challenge,
    nonce,
    redirectUri,
    clientId,
    answer,
    isUsed: false,
  });

  return code;
}

function toEndpoint(url) {
  return `${url.origin}${url.pathname}`;
}

function isAuthorizationUrl(mock, location) {
  return isString(location) && URL.canParse(location) && toEndpoint(new URL(location)) === mock.record.authorizationUrl;
}

function listBindingRequirements(record, params) {
  if (record.isPkceSupported === false) {
    return [
      [isNonEmptyString(params.nonce), 'a nonce'],
      [params.code_challenge === undefined, 'no code_challenge'],
    ];
  }

  return [
    [isNonEmptyString(params.code_challenge), 'a code_challenge'],
    [params.code_challenge_method === CHALLENGE_METHOD, 'code_challenge_method=S256'],
  ];
}

function readAuthorizationRequest(mock, location) {
  const { record } = mock;
  const params = isAuthorizationUrl(mock, location)
    ? Object.fromEntries(new URL(location).searchParams)
    : {};
  const scopes = (params.scope ?? '').split(SCOPE_SEPARATOR);
  const requirements = [
    [isAuthorizationUrl(mock, location), 'the address of the authorization endpoint'],
    [params.response_type === RESPONSE_TYPE, 'response_type=code'],
    [params.client_id === record.clientId, 'the client_id of the record'],
    [URL.canParse(params.redirect_uri ?? ''), 'a redirect_uri'],
    [scopes.includes(OPENID_SCOPE) !== (record.isOpenidOmitted === true), 'a scope with openid, or without it for a record that omits it'],
    [isNonEmptyString(params.state), 'a state'],
    [params.response_mode === record.responseMode, `response_mode=${record.responseMode ?? 'none'}`],
    ...listBindingRequirements(record, params),
    ...Object.entries(record.authorizationParams).map(([name, value]) => [params[name] === value, `${name}=${value}`]),
  ];
  const missing = requirements.filter(([isMet]) => !isMet).map(([, what]) => what);

  if (missing.length) {
    throw new Error(`The mock provider refuses the authorization request: it needs ${missing.join(', ')}`);
  }

  return params;
}

function readAnswered(mock, {
  code, state, error, user,
}) {
  if (code === null) {
    return { error, state };
  }

  return user === null
    ? { code, state }
    : { code, state, [mock.record.formName.field]: JSON.stringify(user) };
}

function authorize(mock, location, {
  claims = {},
  answer = null,
  error = null,
  user = null,
} = {}) {
  const params = readAuthorizationRequest(mock, location);
  const code = error === null
    ? issueCode(mock, {
      claims,
      challenge: params.code_challenge ?? null,
      nonce: params.nonce ?? null,
      redirectUri: params.redirect_uri,
      answer,
    })
    : null;
  const answered = readAnswered(mock, {
    code,
    state: params.state,
    error,
    user,
  });

  if (mock.record.responseMode === RESPONSE_MODE.FORM_POST) {
    return {
      code,
      state: params.state,
      location: params.redirect_uri,
      form: answered,
    };
  }

  const callback = new URL(params.redirect_uri);

  Object.entries(answered).forEach(([name, value]) => callback.searchParams.set(name, value));

  return { code, state: params.state, location: callback.href };
}

async function startMock(t, readFields) {
  const mock = {
    requests: [],
    grants: new Map(),
    refreshTokens: new Map(),
    revoked: [],
    revokeAnswer: null,
  };

  mock.url = await listen(t, handleRequests(mock));
  mock.record = freezeDeep({
    ...MOCK_FIELDS,
    issuers: [mock.url],
    authorizationUrl: `${mock.url}${AUTHORIZE_PATH}`,
    tokenUrl: `${mock.url}${TOKEN_PATH}`,
    ...readFields(mock.url),
  });

  return {
    url: mock.url,
    record: mock.record,
    requests: mock.requests,
    revoked: mock.revoked,
    issueCode: (grant) => issueCode(mock, grant),
    issueAppCode: ({ clientId, claims, answer } = {}) => issueCode(mock, { clientId, claims, answer }),
    issueRefreshToken: (clientId = mock.record.clientId) => issueRefreshToken(mock, { clientId }).refresh_token,
    setRevokeAnswer: (answer) => {
      mock.revokeAnswer = answer;
    },
    authorize: (location, consent) => authorize(mock, location, consent),
    createIdToken: (claims, grant) => createIdToken(mock, claims, grant),
    isAuthorizationUrl: (location) => isAuthorizationUrl(mock, location),
  };
}

export function createMockProvider(t, fields = {}) {
  return startMock(t, () => fields);
}

export function createAppleMockProvider(t, fields = {}) {
  return startMock(t, (url) => ({ ...toAppleFields(url), ...fields }));
}

export function withProvider(providers, record) {
  const isReplaced = providers.some((provider) => provider.id === record.id);

  return isReplaced
    ? providers.map((provider) => (provider.id === record.id ? record : provider))
    : [...providers, record];
}

export function pickProviders(providers, ids) {
  return pick(keyBy(providers, 'id'), ids);
}

// The fetch reaches it only when the record names 127.0.0.1 among its pictureHosts and the app lets it through
// config.http.external.allowedPrivateNetworks.
export async function createPictureServer(t, answer) {
  const requests = [];
  const url = await listen(t, (request, response) => {
    requests.push({ method: request.method, path: request.url, headers: request.headers });
    request.resume();
    answer(request, response);
  });

  return { url, requests };
}

function toStartUrl(fastify, mock, { redirect, link, startQuery }) {
  const query = new URLSearchParams(startQuery);

  if (redirect !== undefined) {
    query.set('redirect', redirect);
  }

  if (link) {
    query.set('link', LINK_VALUE);
  }

  const search = query.size
    ? `?${query}`
    : '';

  return `${fastify.config.app.apiPrefix}${AUTH_ROUTES_PATH}/${mock.record.id}${search}`;
}

function withQuery(url, overrides) {
  Object.entries(overrides).forEach(([name, value]) => {
    if (value === null || value === undefined) {
      url.searchParams.delete(name);
    } else {
      url.searchParams.set(name, value);
    }
  });

  return url;
}

// Undefined for none: inject() writes an empty Cookie header for an empty list.
function toCookieList(cookies, ...more) {
  const list = [
    ...(isArray(cookies) ? cookies : Object.entries(cookies).map(([name, value]) => ({ name, value }))),
    ...more,
  ];

  return list.length
    ? list
    : undefined;
}

// With their paths: inject() sends a cookie only to a path it matches, as a browser does (RFC 6265 §5.1.4).
function readSetCookies(response) {
  return response.cookies
    .filter((cookie) => cookie.maxAge === undefined || cookie.maxAge > 0)
    .map(({ name, value, path }) => ({ name, value, path }));
}

function toPathAndSearch(location) {
  const url = new URL(location);

  return `${url.pathname}${url.search}`;
}

// The page of the provider submits its form cross-site: the browser sends its Origin and none of the Lax cookies of
// the app.
function postForm(fastify, mock, authorization, { callbackForm, postHeaders }) {
  const form = Object.fromEntries(Object.entries({ ...authorization.form, ...callbackForm })
    .filter(([, value]) => value !== null && value !== undefined));

  return fastify.inject({
    method: HTTP_METHOD.POST,
    url: new URL(authorization.location).pathname,
    headers: {
      [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED,
      [ORIGIN_HEADER]: new URL(mock.record.authorizationUrl).origin,
      ...postHeaders,
    },
    payload: new URLSearchParams(form).toString(),
  });
}

async function walkFormCallback(fastify, mock, authorization, options) {
  const post = await postForm(fastify, mock, authorization, options);
  const bounce = post.headers[HEADER.LOCATION] ?? null;
  const isBounce = bounce !== null && toEndpoint(new URL(bounce)) === toEndpoint(new URL(authorization.location));

  if (!isBounce && bounce !== null && new URL(bounce).pathname === new URL(authorization.location).pathname) {
    throw new Error(`The POST of the callback sends the browser to ${bounce}, off the origin of its redirect_uri ${authorization.location}`);
  }

  const callback = isBounce
    ? await fastify.inject({
      method: HTTP_METHOD.GET,
      url: toPathAndSearch(bounce),
      headers: options.headers,
      cookies: toCookieList(options.callbackCookies, ...readSetCookies(options.start), ...readSetCookies(post)),
    })
    : null;

  return { post, callback };
}

async function walkQueryCallback(fastify, authorization, options) {
  const callbackUrl = withQuery(new URL(authorization.location), options.callbackQuery);
  const callback = await fastify.inject({
    method: HTTP_METHOD.GET,
    url: `${callbackUrl.pathname}${callbackUrl.search}`,
    headers: options.headers,
    cookies: toCookieList(options.callbackCookies, ...readSetCookies(options.start)),
  });

  return { post: null, callback };
}

async function walkConsent(fastify, mock, startLocation, { consent, ...options }) {
  const authorization = mock.authorize(startLocation, consent);
  const { post, callback } = authorization.form === undefined
    ? await walkQueryCallback(fastify, authorization, options)
    : await walkFormCallback(fastify, mock, authorization, options);

  return { authorization, post, callback };
}

export async function signInThroughProvider(fastify, mock, {
  claims,
  answer,
  error,
  user,
  redirect,
  link = false,
  cookies = {},
  callbackCookies = cookies,
  startQuery = {},
  callbackQuery = {},
  callbackForm = {},
  postHeaders = {},
  headers = {},
} = {}) {
  const start = await fastify.inject({
    method: HTTP_METHOD.GET,
    url: toStartUrl(fastify, mock, { redirect, link, startQuery }),
    headers,
    cookies: toCookieList(cookies),
  });
  const startLocation = start.headers[HEADER.LOCATION] ?? null;

  if (!mock.isAuthorizationUrl(startLocation)) {
    return {
      start,
      authorization: null,
      post: null,
      callback: null,
      location: startLocation,
    };
  }

  const walked = await walkConsent(fastify, mock, startLocation, {
    consent: {
      claims,
      answer,
      error,
      user,
    },
    start,
    headers,
    callbackCookies,
    callbackQuery,
    callbackForm,
    postHeaders,
  });

  return { start, ...walked, location: (walked.callback ?? walked.post).headers[HEADER.LOCATION] ?? null };
}
