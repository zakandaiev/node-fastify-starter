import { SCHEMA_LIMITS } from '#config/schema.js';
import { linkProvider, signInForNativeApp, signInWithProvider } from '#core/auth/account.js';
import { readAppleNativeSettings } from '#core/auth/apple.js';
import { authenticateRequest } from '#core/auth/authenticate.js';
import { isLoopbackOnlyRequest, readClient } from '#core/auth/client.js';
import { clearAuthCookies, endAuthCookies, setAuthCookies } from '#core/auth/cookie.js';
import { signInForDev } from '#core/auth/dev-login.js';
import { readMiniAppProfile, readMiniAppSettings } from '#core/auth/mini-app.js';
import {
  isNativeTarget,
  setFlowCookies,
  setPostedNameCookie,
  takeFlowCookies,
  toCallbackLocation,
  toNativeLocation,
  toSuccessLocation,
} from '#core/auth/oauth/flow.js';
import {
  CODE_VERIFIER_MAX_LENGTH,
  CODE_VERIFIER_MIN_LENGTH,
  CODE_VERIFIER_REGEXP,
  createAuthorization,
  exchangeAppCode,
  exchangeCode,
  findEnabledProvider,
  listEnabledProviders,
  readFormName,
  readProviderProfile,
} from '#core/auth/oauth/provider.js';
import { refreshSession } from '#core/auth/refresh.js';
import { revokeSession } from '#core/auth/session.js';
import { exchangeSignInCode } from '#core/auth/sign-in-code.js';
import { readRefreshToken } from '#core/auth/token.js';
import { AppError } from '#core/error/index.js';
import { createSchema } from '#core/schema/create-schema.js';
import { withBodyMediaType } from '#core/schema/form.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { SCOPE } from '#enums/scope.js';
import {
  email,
  enumOf,
  text,
  token,
  uuid,
} from '#schemas/common/field.js';
import { timingSafeEqual } from '#utils/hash.js';
import { freezeDeep, pick } from '#utils/object.js';
import { PERSON_NAME_RAW_MAX_LENGTH } from '#utils/person.js';
import { REDIRECT_PATH_MAX_LENGTH, URL_MAX_LENGTH } from '#utils/validate.js';

// The callback of a provider is the path of its start and this: index.js declares it, the start sends the flow cookies
// and the provider there.
export const CALLBACK_PATH = '/callback';

// The sign-in of a Telegram Mini App: under the path of the provider whose identities it signs in to.
export const MINI_APP_PATH = '/mini-app';

// The sign-in of an app through the sheet of Sign in with Apple: under the path of the provider it signs in to.
export const APPLE_NATIVE_PATH = '/native';

const CALLBACK_FORM_KEYS = Object.freeze(['code', 'state', 'error']);

const STATE_KEYS = Object.freeze(['id', 'scopes']);
const DEV_SIGN_IN_KEYS = Object.freeze([...STATE_KEYS, 'accessToken']);

const REDIRECT_URI_FIELD = 'redirectUri';
const NATIVE_FIELDS = Object.freeze(['codeChallenge', REDIRECT_URI_FIELD]);
const LINK_FIELD = 'link';
const REDIRECT_FIELD = 'redirect';

// What a refused native start names, as a schema would: a field its pair needs, a field of the browser that comes with
// them, a deep link the config does not list.
const REQUIRED_OPERATOR = 'required';
const EXCLUDED_OPERATOR = 'not';
const LISTED_OPERATOR = 'enum';

const authState = freezeDeep({
  properties: {
    id: uuid('User id'),
    scopes: { type: 'array', items: text('Scope'), description: 'What the user may do: codes of the scope catalog; * is everything, <resource>:* every action of its resource' },
  },
  example: {
    id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b',
    scopes: [SCOPE.GROUPS_READ, SCOPE.USERS_READ],
  },
});

// The tokens a client without cookies holds, and the whole seconds each lives: a native app has the pair, the dev sign-in
// hands out the access token beside its cookies.
const tokenFields = freezeDeep({
  properties: {
    accessToken: { type: 'string', description: 'The access token, for the header Authorization: Bearer' },
    refreshToken: text('The refresh token, for POST /auth/token/refresh, which replaces it with the next pair', {
      maxLength: SCHEMA_LIMITS.refreshTokenMaxLength,
    }),
    accessExpiresIn: { type: 'integer', description: 'Seconds the access token lives' },
    refreshExpiresIn: { type: 'integer', description: 'Seconds the refresh token lives: the session ends unless it is refreshed by then' },
  },
  example: {
    accessExpiresIn: 600,
    refreshExpiresIn: 2592000,
  },
});

const TOKEN_KEYS = Object.freeze([...STATE_KEYS, ...Object.keys(tokenFields.properties)]);

const devSignIn = freezeDeep({
  properties: {
    email: email('Email of the user to sign in as; a user is made for one nobody holds, with the email verified'),
  },
  example: {
    email: 'anna@example.com',
  },
});

const miniAppSignIn = freezeDeep({
  properties: {
    initData: text('The value of tgWebAppData in the hash of the address the Mini App was opened at, as it is', {
      maxLength: SCHEMA_LIMITS.initDataMaxLength,
    }),
  },
  example: {
    initData: 'user=%7B%22id%22%3A777000%2C%22first_name%22%3A%22Anna%22%7D&auth_date=1767225600&hash=5f2b9c4e0d7a1b3c6e8f0a2d4b6c8e0f1a3b5d7f9e1c3a5b7d9f1e3c5a7b9d1f',
  },
});

const codeExchange = freezeDeep({
  properties: {
    code: token('The code of the deep link the sign-in ended on'),
    codeVerifier: {
      ...text('The PKCE verifier of the app, whose SHA-256 in base64url was the codeChallenge of the start', {
        minLength: CODE_VERIFIER_MIN_LENGTH,
        maxLength: CODE_VERIFIER_MAX_LENGTH,
      }),
      pattern: CODE_VERIFIER_REGEXP.source,
    },
  },
  example: {
    code: 'QlbZmhZYjDPBaZt794uhv3qrbfYX6j0Gb-ROUcepfMo',
    codeVerifier: 'Oq1mjqPtrOXtgFpxej5JIlJ325Sny3z37ttNiJ6AWZM',
  },
});

const appleAppFields = freezeDeep({
  properties: {
    authorizationCode: text('The authorizationCode of the credential the sheet gave the app, as a string: Apple takes it once, within five minutes', {
      maxLength: SCHEMA_LIMITS.authorizationCodeMaxLength,
    }),
    firstName: text('The given name of the fullName of the credential, which the sheet gives at the first consent alone; one that is no name is left out', {
      minLength: 0,
      maxLength: PERSON_NAME_RAW_MAX_LENGTH,
    }),
    lastName: text('The family name of the fullName of the credential, at the first consent alone; one that is no name is left out', {
      minLength: 0,
      maxLength: PERSON_NAME_RAW_MAX_LENGTH,
    }),
  },
  example: {
    bundleId: 'com.example.app',
    authorizationCode: 'c1f4e6b2a9d84e0f8b7a6c5d4e3f2a1b0.0.srsq.9fJ2kL0mN4pQ8rS1tU5vW7xY',
    firstName: 'Anna',
    lastName: 'Kovalenko',
  },
});

const providerFields = freezeDeep({
  properties: {
    id: text('Id of the provider, the segment of its sign-in routes'),
    name: text('Name of the provider, for its sign-in button'),
  },
  example: {
    id: 'google',
    name: 'Google',
  },
});

const PROVIDER_KEYS = Object.freeze(Object.keys(providerFields.properties));

const signInFields = freezeDeep({
  properties: {
    redirect: text('Path of the site the sign-in ends on; one off the site or inside the pages of signing in is left out', {
      maxLength: REDIRECT_PATH_MAX_LENGTH,
    }),
    link: { type: 'boolean', description: 'Link the account at the provider to the user who is signed in, instead of signing in' },
    codeChallenge: token('The PKCE challenge of a native app: the SHA-256 of its verifier in base64url'),
    redirectUri: text('The deep link of a native app the sign-in ends on, as config.oauth.native.redirectUris writes it', {
      maxLength: URL_MAX_LENGTH,
    }),
    code: text('Code the provider has issued', { maxLength: SCHEMA_LIMITS.authorizationCodeMaxLength }),
    state: text('State of the flow, as the provider sends it back'),
    error: text('Error the provider sends back in place of a code, such as access_denied'),
  },
});

export async function getMe(request, reply) {
  return reply.ok(request.user);
}

export const getMeSchema = createSchema(authState)
  .meta({
    tags: ['Auth'],
    summary: 'Get the state of the sign-in',
    description: 'The id and the scopes the access token carries',
  })
  .response(HTTP_STATUS.OK, { data: STATE_KEYS })
  .defaultResponses()
  .build();

export async function getProviders(request, reply) {
  const providers = listEnabledProviders(request.server.config.oauth);

  return reply.list({ data: providers.map((record) => pick(record, PROVIDER_KEYS)) });
}

export const getProvidersSchema = createSchema(providerFields)
  .meta({
    tags: ['Auth'],
    summary: 'List the providers a user can sign in with',
    description: 'Those with both of their credentials, in the order of the config: the buttons of the sign-in page',
  })
  .response(HTTP_STATUS.OK, { data: PROVIDER_KEYS, format: 'array' })
  .defaultResponses()
  .build();

// A redirect of a sign-in carries its cookies, or the code of a native one: a cache that kept it would hand them on.
function redirectUnstored(reply, location, status = HTTP_STATUS.FOUND) {
  return reply
    .header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE)
    .redirect(location, status);
}

function readProvider(request) {
  return findEnabledProvider(request.server.config.oauth, request.routeOptions.config.providerId);
}

function toRedirectUri(config, callbackPath) {
  return `${config.app.url}${callbackPath}`;
}

// A native start names both of its fields and neither of the browser: an app has no session in the system browser to
// link to, and its sign-in ends at its deep link alone.
function findNativeRefusal(query, config) {
  const missing = NATIVE_FIELDS.find((field) => query[field] === undefined);

  if (missing !== undefined) {
    return {
      column: missing,
      columnValue: null,
      operator: REQUIRED_OPERATOR,
      operatorValue: null,
    };
  }

  if (query.link === true || query.redirect !== undefined) {
    const column = query.link === true
      ? LINK_FIELD
      : REDIRECT_FIELD;

    return {
      column,
      columnValue: query[column],
      operator: EXCLUDED_OPERATOR,
      operatorValue: NATIVE_FIELDS,
    };
  }

  return isNativeTarget(query.redirectUri, config)
    ? null
    : {
      column: REDIRECT_URI_FIELD,
      columnValue: query.redirectUri,
      operator: LISTED_OPERATOR,
      operatorValue: null,
    };
}

// Before readLinkSession(), which authenticates: a native start is refused for its query alone.
function readNativeStart(request) {
  const { query } = request;

  if (NATIVE_FIELDS.every((field) => query[field] === undefined)) {
    return null;
  }

  const refusal = findNativeRefusal(query, request.server.config);

  if (refusal !== null) {
    throw new AppError(ERROR_CODE.VALIDATION_ERROR, { validation: [refusal] });
  }

  return { codeChallenge: query.codeChallenge, target: query.redirectUri };
}

// A link is asked for by a user who is signed in: its flow carries the session it starts under.
async function readLinkSession(request) {
  if (request.query.link !== true) {
    return null;
  }

  const { session } = await authenticateRequest(request);

  return session.id;
}

export async function getSignIn(request, reply) {
  const { config } = request.server;
  const callbackPath = `${request.routeOptions.url}${CALLBACK_PATH}`;
  const native = readNativeStart(request);
  const sid = await readLinkSession(request);
  const { url, state, verifier } = createAuthorization(readProvider(request), { redirectUri: toRedirectUri(config, callbackPath) });
  const ending = native ?? { codeChallenge: null, target: request.query.redirect ?? null };

  setFlowCookies(reply, {
    path: callbackPath,
    state,
    verifier,
    sid,
    ...ending,
  });

  return redirectUnstored(reply, url);
}

export const getSignInSchema = createSchema(signInFields)
  .meta({
    tags: ['Auth'],
    summary: 'Start a sign-in through the provider',
    description: 'A navigation of the browser, not a call: it is sent to the provider, with the cookies of the flow on the path of the callback. A failure sends it to the sign-in page with authError=<code>; a failed link sends it to its redirect with authError=<code>. With codeChallenge and redirectUri, the sign-in of a native app in the system browser: it ends at that deep link with code=<code> for POST /auth/token, and fails there with authError=<code>; it takes neither link nor redirect, and a deep link the config does not list fails on the sign-in page',
  })
  .query(['redirect', 'link', 'codeChallenge', 'redirectUri'])
  .response(HTTP_STATUS.FOUND, { description: 'To the provider, or to the page or the deep link that tells of the failure' })
  .build();

// The location first: nothing is written for a sign-in whose answer could not be sent.
async function finishSignIn(request, reply, flow) {
  const location = toSuccessLocation(request.server.config, { target: flow.started.target });
  const issued = await signInWithProvider({
    providerId: flow.record.id,
    profile: flow.profile,
    grant: flow.grant,
    client: flow.client,
    request,
  });

  setAuthCookies(reply, issued);

  return redirectUnstored(reply, location);
}

// Finished under the session it was started under alone, and before the code is spent: the browser may have changed
// its user in between.
async function readLinkUser(request, sid) {
  const { user, session } = await authenticateRequest(request);

  if (!timingSafeEqual(session.id, sid)) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  return user.id;
}

async function finishLink(request, reply, flow) {
  const location = toSuccessLocation(request.server.config, { target: flow.started.target, linkedProviderId: flow.record.id });

  await linkProvider({
    userId: flow.userId,
    providerId: flow.record.id,
    profile: flow.profile,
    grant: flow.grant,
    request,
  });

  return redirectUnstored(reply, location);
}

// No session and no cookie: the app makes its session by the exchange of the code. The deep link has passed the
// allow-list with the flow cookies, so the location cannot fail once the code is written.
async function finishNativeSignIn(request, reply, flow) {
  const { codeChallenge, target } = flow.started;
  const { code } = await signInForNativeApp({
    providerId: flow.record.id,
    profile: flow.profile,
    grant: flow.grant,
    codeChallenge,
    request,
  });

  return redirectUnstored(reply, toNativeLocation(request.server.config, { target, code }));
}

// The state of the query is that of the cookie in the browser that started the flow alone: the callback URL of
// another flow, sent to a victim, signs nobody in.
export async function getSignInCallback(request, reply) {
  const client = readClient(request);
  const { config } = request.server;
  const callbackPath = request.routeOptions.url;
  const started = takeFlowCookies(request, reply, { path: callbackPath });
  const { code, state, error } = request.query;

  if (started === null || error !== undefined || code === undefined || !timingSafeEqual(started.state, state)) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  const userId = started.sid === null
    ? null
    : await readLinkUser(request, started.sid);
  const record = readProvider(request);
  const { claims, grant } = await exchangeCode(record, { code, verifier: started.verifier, redirectUri: toRedirectUri(config, callbackPath) });
  const flow = {
    record,
    profile: readProviderProfile(record, claims, started.postedName ?? {}),
    grant,
    started,
  };

  if (started.codeChallenge !== null) {
    return finishNativeSignIn(request, reply, flow);
  }

  return userId === null
    ? finishSignIn(request, reply, { ...flow, client })
    : finishLink(request, reply, { ...flow, userId });
}

export const getSignInCallbackSchema = createSchema(signInFields)
  .meta({
    tags: ['Auth'],
    summary: 'Finish a sign-in through the provider',
    description: 'Where the provider sends the browser back; it answers with a redirect alone. A sign-in sets the cookies of its session and ends on the redirect of its start, a link adds linked=<id>, and the sign-in of a native app ends at its deep link with code=<code> and sets no cookie of a session. A failure ends on the sign-in page with authError=<code>, a failed link on its redirect, a failed native sign-in at its deep link. The cookies of the flow are cleared once they are read, whatever comes next',
  })
  .query(['code', 'state', 'error'])
  .response(HTTP_STATUS.FOUND, { description: 'To the page or the deep link the sign-in ends on, or to the one that tells of the failure' })
  .build();

// The answer a provider posts from its page: the browser goes on to the GET of the callback with what the GET reads,
// where the cookies of the flow ride. A name it posted waits for that GET in a cookie of its own; nothing else is read or
// written here.
export async function postSignInCallback(request, reply) {
  const callbackPath = request.routeOptions.url;
  const { code, state, error } = request.body;

  setPostedNameCookie(reply, { path: callbackPath, state, name: readFormName(readProvider(request), request.body) });

  return redirectUnstored(reply, toCallbackLocation(request.server.config, callbackPath, { code, state, error }), HTTP_STATUS.SEE_OTHER);
}

// The form a provider of responseMode form_post posts, under its media type: another one is a 415, and a field the form
// does not declare is dropped as a query drops it.
export function readFormCallbackSchema(provider) {
  const nameFields = provider.formName === undefined
    ? {}
    : {
      [provider.formName.field]: text('JSON of the user the provider posts at the first consent alone, with the name', {
        maxLength: SCHEMA_LIMITS.formNameMaxLength,
      }),
    };
  const fields = { ...pick(signInFields.properties, CALLBACK_FORM_KEYS), ...nameFields };
  const schema = createSchema({ properties: fields })
    .meta({
      tags: ['Auth'],
      summary: `Take the answer ${provider.name} posts to the callback`,
      description: 'Where the page of the provider posts the code, cross-site: the browser is sent on to the GET of the callback with code, state and error, where the cookies of the flow ride, and the name the provider posted waits for it in a cookie bound to the state. A failure goes on to the GET as its error',
    })
    .body(Object.keys(fields))
    .response(HTTP_STATUS.SEE_OTHER, { description: 'To the GET of the callback, which finishes the sign-in' })
    .response(HTTP_STATUS.FOUND, { description: 'To the GET of the callback with the error of a refused POST' })
    .build();

  return withBodyMediaType(schema, MEDIA_TYPE.FORM_URLENCODED);
}

// reply.raw tells of a client that has gone: request.raw is destroyed after every POST read to its end.
function rotate(request, reply, refreshToken) {
  return refreshSession({
    token: refreshToken,
    request,
    isAbandoned: () => reply.raw.destroyed,
  });
}

async function rotateCookie(request, reply) {
  try {
    return await rotate(request, reply, readRefreshToken(request));
  } catch (error) {
    if (error?.code === ERROR_CODE.SESSION_REVOKED) {
      clearAuthCookies(reply);
    }

    throw error;
  }
}

export async function postRefresh(request, reply) {
  const issued = await rotateCookie(request, reply);

  setAuthCookies(reply, issued);

  return reply.ok({ id: issued.userId, scopes: issued.scopes });
}

export const postRefreshSchema = createSchema(authState)
  .meta({
    tags: ['Auth'],
    summary: 'Rotate the tokens',
    description: 'Takes the refresh token from its cookie only and sets new cookies. SESSION_REVOKED: the session is over, also because the token had been replaced before; the cookies are cleared. AUTHENTICATION_ERROR: there is no usable token, or the session has changed since it was read (another request has just rotated the token, or the session has ended); the cookies stay. 503: nothing was rotated, try again',
  })
  .response(HTTP_STATUS.OK, { data: STATE_KEYS })
  .defaultResponses()
  .build();

export async function postLogout(request, reply) {
  await revokeSession({ sid: request.session.id, userId: request.user.id });
  endAuthCookies(request, reply);

  return reply.noContent();
}

export const postLogoutSchema = createSchema(authState)
  .meta({ tags: ['Auth'], summary: 'End the current session' })
  .response(HTTP_STATUS.NO_CONTENT)
  .defaultResponses()
  .build();

// The pair goes in the body alone, which nobody may store: the routes of a native app set and clear no cookie.
function sendTokens(reply, issued) {
  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return reply.ok({
    id: issued.userId,
    scopes: issued.scopes,
    accessToken: issued.accessToken,
    refreshToken: issued.refreshToken,
    accessExpiresIn: issued.accessTtl,
    refreshExpiresIn: issued.refreshTtl,
  });
}

export async function postToken(request, reply) {
  const client = readClient(request);
  const issued = await exchangeSignInCode({
    code: request.body.code,
    verifier: request.body.codeVerifier,
    client,
    isAbandoned: () => reply.raw.destroyed,
  });

  return sendTokens(reply, issued);
}

export const postTokenSchema = createSchema(authState, tokenFields, codeExchange)
  .meta({
    tags: ['Auth'],
    summary: 'Exchange the code of a native sign-in for a pair of tokens',
    description: 'There while config.oauth.native lists a deep link. Takes the code the sign-in of a native app ended with at its deep link, and the PKCE verifier of its start, once; makes the session for the client of this request and answers its pair in the body, with no cookie. AUTHENTICATION_ERROR: the code is unknown, has expired or has been spent, or the verifier is not the one of its challenge: sign in again. AUTHORIZATION_ERROR: the user is blocked. 503: nothing was spent, send the same code again',
  })
  .body(['code', 'codeVerifier'], { required: ['code', 'codeVerifier'] })
  .response(HTTP_STATUS.OK, { data: TOKEN_KEYS })
  .defaultResponses()
  .build();

export async function postTokenRefresh(request, reply) {
  return sendTokens(reply, await rotate(request, reply, request.body.refreshToken));
}

export const postTokenRefreshSchema = createSchema(authState, tokenFields)
  .meta({
    tags: ['Auth'],
    summary: 'Rotate the tokens of a native app',
    description: 'There while config.oauth.native lists a deep link or config.oauth.appleNative lists an app. Takes the refresh token from the body only, rotates it as POST /auth/refresh does and answers the new pair in the body, with no cookie. SESSION_REVOKED: the session is over, also because the token had been replaced before: sign in again. AUTHENTICATION_ERROR: there is no usable token, or the session has changed since it was read (another request has just rotated the token, or the session has ended). 503: nothing was rotated, try again',
  })
  .body(['refreshToken'], { required: ['refreshToken'] })
  .response(HTTP_STATUS.OK, { data: TOKEN_KEYS })
  .defaultResponses()
  .build();

// Before the body is read: a client that is not on this machine meets a route that is not there, whatever it sends.
export async function hideOffLoopback(request, reply) {
  if (isLoopbackOnlyRequest(request)) {
    return true;
  }

  reply.callNotFound();

  // The reply, not a value: the hooks wait until it is sent and never go on to the body and the handler.
  return reply;
}

export async function postLoginDev(request, reply) {
  const issued = await signInForDev({ email: request.body.email, client: readClient(request), request });

  setAuthCookies(reply, issued);
  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return reply.ok({ id: issued.userId, scopes: issued.scopes, accessToken: issued.accessToken });
}

export const postLoginDevSchema = createSchema(authState, tokenFields, devSignIn)
  .meta({
    tags: ['Auth'],
    summary: 'Sign in by an email alone, in dev mode',
    description: 'There in dev mode only, and for a request of this machine only: a client of another address, or one through a proxy that is not on this machine, gets 404. A session of dev mode; the body carries the access token for Authorization: Bearer beside the cookies',
  })
  .body(['email'], { required: ['email'] })
  .response(HTTP_STATUS.OK, { data: DEV_SIGN_IN_KEYS })
  .defaultResponses()
  .build();

export async function postMiniApp(request, reply) {
  const settings = readMiniAppSettings(request.server.config);
  const issued = await signInWithProvider({
    providerId: settings.provider.id,
    profile: readMiniAppProfile(settings, request.body.initData),
    client: readClient(request),
    request,
  });

  setAuthCookies(reply, issued);
  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return reply.ok({ id: issued.userId, scopes: issued.scopes });
}

export const postMiniAppSchema = createSchema(authState, miniAppSignIn)
  .meta({
    tags: ['Auth'],
    summary: 'Sign in by the initData of a Telegram Mini App',
    description: 'There while the bot of Telegram is set and config.oauth.miniApp is on. Signs in to the user of the Telegram identity, the same one the sign-in through Telegram finds, and makes a user for an identity nobody holds; sets the cookies of the session. AUTHENTICATION_ERROR: initData is not signed by the bot, is older than config.oauth.miniApp.maxAge, or names no user: open the Mini App again',
  })
  .body(['initData'], { required: ['initData'] })
  .response(HTTP_STATUS.OK, { data: STATE_KEYS })
  .defaultResponses()
  .build();

// The sheet of an app hands over the code it got for that app: exchanged as that app, it signs in to the identity the
// sign-in on the web reaches too, and answers with the pair of a native app.
export async function postAppleNative(request, reply) {
  const { provider } = readAppleNativeSettings(request.server.config);
  const {
    bundleId,
    authorizationCode,
    firstName,
    lastName,
  } = request.body;
  const { claims, grant } = await exchangeAppCode(provider, { code: authorizationCode, clientId: bundleId });
  const issued = await signInWithProvider({
    providerId: provider.id,
    profile: readProviderProfile(provider, claims, { firstName, lastName }),
    grant,
    client: readClient(request),
    request,
  });

  return sendTokens(reply, issued);
}

// The apps it takes are those of config.oauth.appleNative: another bundle id is a 422 before any call to Apple.
export function readAppleNativeSchema(settings) {
  const appFields = {
    properties: {
      bundleId: enumOf(settings.bundleIds, 'The bundle id of the app, as config.oauth.appleNative lists it: Apple issued the code to it'),
      ...appleAppFields.properties,
    },
    example: appleAppFields.example,
  };

  return createSchema(authState, tokenFields, appFields)
    .meta({
      tags: ['Auth'],
      summary: `Sign in by the credential of the ${settings.provider.name} sheet of an app`,
      description: 'There while config.oauth.appleNative lists an app and the key that signs its client secret is set. Takes the authorizationCode the sheet of Sign in with Apple gave the app, and the name it gave at the first consent; exchanges the code as that app, signs in to the identity of the person, the one the sign-in on the web finds too, and makes a user for one nobody holds; answers the pair of a native app in the body, with no cookie, for POST /auth/token/refresh. AUTHENTICATION_ERROR: the code is spent, has expired or was issued to another app: show the sheet again. AUTHORIZATION_ERROR: the user is blocked. CONTACT_TAKEN: another account holds the email unconfirmed, or as an admin address no provider confirmed, so nothing was merged or created',
    })
    .body(['bundleId', 'authorizationCode', 'firstName', 'lastName'], { required: ['bundleId', 'authorizationCode'] })
    .response(HTTP_STATUS.OK, { data: TOKEN_KEYS })
    .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CONTACT_TAKEN] })
    .response(HTTP_STATUS.BAD_GATEWAY)
    .defaultResponses()
    .build();
}
