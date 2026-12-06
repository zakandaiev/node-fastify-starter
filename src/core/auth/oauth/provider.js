import { toCredentialEnvNames } from '#config/oauth.js';
import { isAllowedTarget } from '#core/auth/oauth/flow.js';
import { getContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import {
  fetchUpstream,
  isSuccessStatus,
  maskUrl,
  toUpstreamAppError,
  UpstreamError,
} from '#core/http/index.js';
import { AUTH_ROUTE } from '#enums/auth-route.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { unique } from '#utils/array.js';
import {
  assertDurations,
  convertStringToSeconds,
  fromUnixSeconds,
  isFuture,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { decodeBase64Url, isBase64Url } from '#utils/encoding.js';
import { sha256, timingSafeEqual } from '#utils/hash.js';
import { isHeaderToken, toBasicCredentials } from '#utils/header.js';
import { decodeSigningKey, JWT_ALGORITHM, signJwt } from '#utils/jwt.js';
import { compact, findUnknownKey, getPath } from '#utils/object.js';
import { toValidPersonName } from '#utils/person.js';
import { randomToken } from '#utils/random.js';
import {
  isArray,
  isBoolean,
  isNonEmptyArray,
  isNonEmptyString,
  isNonNegativeInteger,
  isNumber,
  isObject,
  isPositiveInteger,
  isString,
  parseJsonObject,
} from '#utils/type.js';
import {
  isHostname,
  isNativeRedirectUri,
  isSafeRedirectPath,
  isSecureWebUrl,
  isWebUrl,
  toValidEmail,
  URL_MAX_LENGTH,
} from '#utils/validate.js';

// The routes of a provider are /<id> and /<id>/callback beside these: a provider of such an id would take a route's place.
export const RESERVED_ROUTE_NAMES = Object.freeze(Object.values(AUTH_ROUTE));

// Up to the length of user_identities.provider.
const ID_REGEXP = /^[a-z][a-z0-9-]{0,31}$/;

// The flow sets them itself: given by a record, they would change what the sign-in asks for or where it comes back.
const FLOW_PARAMS = Object.freeze([
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'response_mode',
  'nonce',
]);

const OPENID_SCOPE = 'openid';
const SCOPE_SEPARATOR = ' ';

const ONE_NAME_CLAIMS = Object.freeze(['email', 'isEmailVerified', 'picture']);
const NAME_CLAIMS = Object.freeze(['firstName', 'lastName']);
const CLAIM_KEYS = Object.freeze(['subject', ...ONE_NAME_CLAIMS, ...NAME_CLAIMS]);

const PICTURE_SIZE_KEYS = Object.freeze(['pattern', 'replacement']);
const SIZE_PLACEHOLDER = '{size}';

const DURATION_KEYS = Object.freeze(['stateTtl', 'timeout', 'pictureTimeout']);
const MINI_APP_DURATION_KEYS = Object.freeze(['maxAge', 'clockSkew']);
const MINI_APP_KEYS = Object.freeze(['providerId', ...MINI_APP_DURATION_KEYS]);
const NATIVE_DURATION_KEYS = Object.freeze(['codeTtl']);
const NATIVE_KEYS = Object.freeze(['redirectUris', ...NATIVE_DURATION_KEYS]);
const APPLE_NATIVE_KEYS = Object.freeze(['providerId', 'bundleIds']);
const EMAIL_CLAIMS = Object.freeze(['email', 'isEmailVerified']);
const PATH_KEYS = Object.freeze(['successPath', 'failurePath', 'signInSection']);

const FLAG_KEYS = Object.freeze(['isOpenidOmitted', 'isPkceSupported']);
const CLIENT_SECRET_JWT_DURATION_KEYS = Object.freeze(['ttl']);
const CLIENT_SECRET_JWT_KEYS = Object.freeze(['audience', ...CLIENT_SECRET_JWT_DURATION_KEYS]);
const FORM_NAME_KEYS = Object.freeze(['field', 'firstName', 'lastName']);
const SIGNING_CREDENTIALS = Object.freeze(['teamId', 'keyId', 'privateKey']);

// Apple names a team and a key by ten upper-case letters and digits.
const SIGNING_ID_REGEXP = /^[A-Z0-9]{10}$/;

// A bundle id of Apple: letters, digits and "-" in parts parted by dots.
const BUNDLE_ID_REGEXP = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

// The lengths of provider_tokens.client_id and refresh_token: a token that would not fit is not kept.
const CLIENT_ID_MAX_LENGTH = 255;
const GRANT_TOKEN_MAX_LENGTH = 1024;

const RESPONSE_TYPE = 'code';
const CHALLENGE_METHOD = 'S256';
const CHALLENGE_ENCODING = 'base64url';
const GRANT_TYPE = 'authorization_code';
const INVALID_GRANT = 'invalid_grant';
const TOKEN_TYPE_HINT = 'refresh_token';

// A space of a query parameter as RFC 3986 writes it: Apple has refused the "+" of a form in its scope.
const FORM_SPACE = '+';
const QUERY_SPACE = '%20';

// RFC 7636 §4.1: what the verifier of a client is made of, and how long it is.
export const CODE_VERIFIER_MIN_LENGTH = 43;
export const CODE_VERIFIER_MAX_LENGTH = 128;
export const CODE_VERIFIER_REGEXP = new RegExp(`^[A-Za-z0-9._~-]{${CODE_VERIFIER_MIN_LENGTH},${CODE_VERIFIER_MAX_LENGTH}}$`);

const SERVICE_PREFIX = 'oauth-';
const UTF8 = 'utf8';

const JWT_SEPARATOR = '.';
const JWT_PART_COUNT = 3;
const JWT_PAYLOAD_INDEX = 1;

// RFC 6749 §5.2. Nothing else of an answer goes into an error: error_description and the body are the provider's text.
const OAUTH_ERROR_REGEXP = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;
const OAUTH_ERROR_MAX_LENGTH = 64;

// The length of user_identities.provider_user_id, and of a sub in OIDC. utf8mb4_bin is PAD SPACE: "alice " would find
// the identity of "alice", so a subject neither starts nor ends with a space.
const SUBJECT_REGEXP = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const SUBJECT_MAX_LENGTH = 255;

// The check a failed exchange names: on the UpstreamError of the answer, or in the cause of AUTHENTICATION_ERROR for the
// nonce.
const CHECK = Object.freeze({
  JSON: 'json',
  ERROR: 'error',
  ID_TOKEN: 'id_token',
  ISSUER: 'iss',
  AUDIENCE: 'aud',
  AUTHORIZED_PARTY: 'azp',
  EXPIRY: 'exp',
  NONCE: 'nonce',
  SUBJECT: 'subject',
});

const AUTHORIZATION_SIGNATURE = 'createAuthorization(provider, { redirectUri })';
const EXCHANGE_SIGNATURE = 'exchangeCode(provider, { code, verifier, redirectUri })';
const APP_EXCHANGE_SIGNATURE = 'exchangeAppCode(provider, { code, clientId })';
const REVOKE_SIGNATURE = 'revokeGrant(provider, { clientId, token })';
const PICTURE_URLS_SIGNATURE = 'listPictureUrls(provider, { pictureUrl, size })';

function describeProvider(provider, index) {
  return isString(provider?.id)
    ? `config.oauth provider "${provider.id}"`
    : `config.oauth provider #${index}`;
}

function assertId(id, label) {
  if (!isString(id) || !ID_REGEXP.test(id)) {
    throw new TypeError(`${label} requires an id of lower-case letters, digits and "-" that starts with a letter, up to 32 characters`);
  }

  if (RESERVED_ROUTE_NAMES.includes(id)) {
    throw new TypeError(`${label} requires an id that is not the name of an auth route: ${RESERVED_ROUTE_NAMES.join(', ')}`);
  }
}

// The id_token is trusted for coming from the token endpoint over TLS.
function assertEndpoints(provider, label) {
  const key = ['authorizationUrl', 'tokenUrl'].find((name) => !isSecureWebUrl(provider[name]));

  if (key !== undefined) {
    throw new TypeError(`${label} requires ${key} to be an https URL without credentials, http only on a loopback host`);
  }
}

function isNameClaims(value) {
  return isNonEmptyString(value) || (isNonEmptyArray(value) && value.every((name) => isNonEmptyString(name)));
}

function isOptional(value, isValid) {
  return value === undefined || isValid(value);
}

// A key of another name would be a typo, and its claim would be left unread without a word.
function assertClaims(claims, label) {
  const isValid = isObject(claims)
    && Object.keys(claims).every((key) => CLAIM_KEYS.includes(key))
    && isNonEmptyString(claims.subject)
    && ONE_NAME_CLAIMS.every((key) => isOptional(claims[key], isNonEmptyString))
    && NAME_CLAIMS.every((key) => isOptional(claims[key], isNameClaims));

  if (!isValid) {
    throw new TypeError(`${label} requires claims of the keys ${CLAIM_KEYS.join(', ')}: subject, email, isEmailVerified and picture each the name of one claim, firstName and lastName a name or a list of names`);
  }
}

// The address of the picture comes from the provider: it and each of its redirects must stay on these hosts.
function assertPictureHosts({ claims, pictureHosts }, label) {
  const isPictureRead = claims.picture !== undefined;

  if (!isPictureRead && pictureHosts !== undefined) {
    throw new TypeError(`${label} names pictureHosts without claims.picture: no picture would be fetched from them`);
  }

  if (isPictureRead && !(isNonEmptyArray(pictureHosts) && pictureHosts.every((host) => isHostname(host)))) {
    throw new TypeError(`${label} requires pictureHosts beside claims.picture: a list of the hosts its picture may come from, each in lower case and without a port`);
  }
}

function compilePattern(source) {
  try {
    return new RegExp(source);
  } catch {
    return null;
  }
}

function assertSizeRule(rule, label) {
  if (!isObject(rule)) {
    throw new TypeError(`${label} requires pictureSize to be a plain object of ${PICTURE_SIZE_KEYS.join(' and ')}`);
  }

  const unknownKey = findUnknownKey(rule, PICTURE_SIZE_KEYS);

  if (unknownKey !== undefined) {
    throw new TypeError(`${label} names "${unknownKey}" in pictureSize, which nothing reads: it takes ${PICTURE_SIZE_KEYS.join(', ')}`);
  }

  if (!isNonEmptyString(rule.pattern) || compilePattern(rule.pattern) === null) {
    throw new TypeError(`${label} requires pictureSize.pattern to be the source of a RegExp: a text that compiles, not empty`);
  }

  if (!isString(rule.replacement) || !rule.replacement.includes(SIZE_PLACEHOLDER)) {
    throw new TypeError(`${label} requires pictureSize.replacement to be a text with "${SIZE_PLACEHOLDER}" where the size goes`);
  }
}

function assertPictureSize({ claims, pictureSize }, label) {
  if (pictureSize !== undefined && claims.picture === undefined) {
    throw new TypeError(`${label} names pictureSize without claims.picture: there is no address of a picture to resize`);
  }

  if (pictureSize !== undefined) {
    assertSizeRule(pictureSize, label);
  }
}

function assertAuthorizationParams({ authorizationParams, authorizationUrl }, label) {
  if (!isObject(authorizationParams) || !Object.values(authorizationParams).every((value) => isString(value))) {
    throw new TypeError(`${label} requires authorizationParams to be a plain object of string values`);
  }

  const names = [...Object.keys(authorizationParams), ...new URL(authorizationUrl).searchParams.keys()];
  const name = names.find((key) => FLOW_PARAMS.includes(key));

  if (name !== undefined) {
    throw new TypeError(`${label} names "${name}" in authorizationParams or in the query of authorizationUrl: the flow sets it itself`);
  }
}

function isSet(value) {
  return value !== undefined && value !== null;
}

function isSignedSecret(provider) {
  return provider?.clientSecretJwt !== undefined;
}

function assertSecretPair({ id, clientId, clientSecret }, label) {
  const names = toCredentialEnvNames(id);

  if (isSet(clientId) !== isSet(clientSecret)) {
    throw new TypeError(`${label} has one credential without the other: set both ${names.clientId} and ${names.clientSecret}, or neither`);
  }

  if (isSet(clientId) && !(isNonEmptyString(clientId) && isNonEmptyString(clientSecret))) {
    throw new TypeError(`${label} requires ${names.clientId} and ${names.clientSecret} to be non-empty strings`);
  }
}

function isSigningId(value) {
  return isString(value) && SIGNING_ID_REGEXP.test(value);
}

function isSigningKeySet(provider) {
  return isSigningId(provider.teamId)
    && isSigningId(provider.keyId)
    && decodeSigningKey(provider.privateKey, JWT_ALGORITHM.ES256) !== null;
}

// The client id needs the key that signs its secret; the key alone serves the apps of config.oauth.appleNative.
function assertSigningKey(provider, label) {
  const names = toCredentialEnvNames(provider.id);
  const keyNames = `${names.teamId}, ${names.keyId} and ${names.privateKey}`;
  const setCount = SIGNING_CREDENTIALS.filter((key) => isSet(provider[key])).length;

  if (isSet(provider.clientSecret)) {
    throw new TypeError(`${label} signs its client secret and reads no ${names.clientSecret}: remove it`);
  }

  if (setCount !== 0 && setCount !== SIGNING_CREDENTIALS.length) {
    throw new TypeError(`${label} has part of the key that signs its client secret: set ${keyNames} together, or none`);
  }

  if (isSet(provider.clientId) && setCount === 0) {
    throw new TypeError(`${label} has ${names.clientId} without the key that signs its client secret: set ${keyNames} too`);
  }

  if (setCount !== 0 && !isSigningKeySet(provider)) {
    throw new TypeError(`${label} requires ${names.teamId} and ${names.keyId} of ten upper-case letters and digits, and ${names.privateKey} to be the .p8 key of P-256 in base64url of its text: "npm run keygen -- --apple=<.p8 file>" prints it`);
  }

  if (isSet(provider.clientId) && !isNonEmptyString(provider.clientId)) {
    throw new TypeError(`${label} requires ${names.clientId} to be a non-empty string`);
  }
}

// A client id is written beside the token of a grant to revoke.
function assertCredentials(provider, label) {
  if (isSignedSecret(provider)) {
    assertSigningKey(provider, label);
  } else {
    assertSecretPair(provider, label);
  }

  if (provider.revocationUrl !== undefined && isNonEmptyString(provider.clientId) && provider.clientId.length > CLIENT_ID_MAX_LENGTH) {
    throw new TypeError(`${label} requires ${toCredentialEnvNames(provider.id).clientId} of at most ${CLIENT_ID_MAX_LENGTH} characters, which its revocation keeps`);
  }
}

function assertFlags(provider, label) {
  const key = FLAG_KEYS.find((name) => !isOptional(provider[name], isBoolean));

  if (key !== undefined) {
    throw new TypeError(`${label} requires ${key} to be a boolean when it is given`);
  }
}

// Without openid a provider of OIDC issues no id_token; one that issues it anyway says so, and asks for no openid.
function assertScope({ scope, isOpenidOmitted = false }, label) {
  const scopes = isString(scope)
    ? scope.split(SCOPE_SEPARATOR)
    : null;

  if (scopes === null || scopes.includes(OPENID_SCOPE) === isOpenidOmitted) {
    throw new TypeError(isOpenidOmitted
      ? `${label} has isOpenidOmitted and requires a scope without "${OPENID_SCOPE}"`
      : `${label} requires a scope that holds "${OPENID_SCOPE}": without it there is no id_token`);
  }
}

function assertResponseMode({ responseMode }, label) {
  if (!isOptional(responseMode, (mode) => Object.values(RESPONSE_MODE).includes(mode))) {
    throw new TypeError(`${label} requires responseMode, when it is given, to be one of: ${Object.values(RESPONSE_MODE).join(', ')}`);
  }
}

function assertClientSecretJwt({ clientSecretJwt }, label) {
  if (clientSecretJwt === undefined) {
    return false;
  }

  const isForm = isObject(clientSecretJwt)
    && findUnknownKey(clientSecretJwt, CLIENT_SECRET_JWT_KEYS) === undefined
    && isNonEmptyString(clientSecretJwt.audience);

  if (!isForm) {
    throw new TypeError(`${label} requires clientSecretJwt to be { ${CLIENT_SECRET_JWT_KEYS.join(', ')} }: the "aud" and the life of the JWT it signs`);
  }

  assertDurations(clientSecretJwt, CLIENT_SECRET_JWT_DURATION_KEYS, `${label} clientSecretJwt`);

  return true;
}

// The form exists for a provider that posts its answer alone; a path names a key of the JSON at each dot.
function assertFormName({ formName, responseMode }, label) {
  if (formName === undefined) {
    return false;
  }

  const isForm = isObject(formName)
    && findUnknownKey(formName, FORM_NAME_KEYS) === undefined
    && isNonEmptyString(formName.field)
    && [formName.firstName, formName.lastName].every((path) => isOptional(path, isNonEmptyString))
    && (formName.firstName !== undefined || formName.lastName !== undefined);

  if (!isForm) {
    throw new TypeError(`${label} requires formName to be { field, firstName, lastName }: the field of the form and the dotted paths of the names in its JSON, one of them at least`);
  }

  if (responseMode !== RESPONSE_MODE.FORM_POST) {
    throw new TypeError(`${label} names formName without responseMode "${RESPONSE_MODE.FORM_POST}": no form comes to its callback`);
  }

  return true;
}

function assertRevocationUrl({ revocationUrl }, label) {
  if (!isOptional(revocationUrl, isSecureWebUrl)) {
    throw new TypeError(`${label} requires revocationUrl to be an https URL without credentials, http only on a loopback host`);
  }
}

function assertProvider(provider, label) {
  if (!isObject(provider)) {
    throw new TypeError(`${label} requires a record`);
  }

  assertId(provider.id, label);

  if (!isNonEmptyString(provider.name)) {
    throw new TypeError(`${label} requires a name, which the sign-in button shows`);
  }

  if (!isNonEmptyArray(provider.issuers) || !provider.issuers.every((issuer) => isNonEmptyString(issuer))) {
    throw new TypeError(`${label} requires issuers, a list of the values its id_token may give in "iss"`);
  }

  assertEndpoints(provider, label);
  assertFlags(provider, label);
  assertScope(provider, label);

  if (!Object.values(CLIENT_AUTHENTICATION).includes(provider.clientAuthentication)) {
    throw new TypeError(`${label} requires clientAuthentication to be one of: ${Object.values(CLIENT_AUTHENTICATION).join(', ')}`);
  }

  assertClaims(provider.claims, label);
  assertPictureHosts(provider, label);
  assertPictureSize(provider, label);
  assertAuthorizationParams(provider, label);
  assertResponseMode(provider, label);
  assertClientSecretJwt(provider, label);
  assertFormName(provider, label);
  assertRevocationUrl(provider, label);
  assertCredentials(provider, label);
}

function assertUniqueIds(providers) {
  const ids = providers.map((provider) => provider.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);

  if (repeated !== undefined) {
    throw new TypeError(`config.oauth holds two providers of the id "${repeated}"`);
  }
}

// A success path inside the pages of signing in and out would end every sign-in on one of them, a sign-out included.
function assertPaths(oauthConfig) {
  const key = PATH_KEYS.find((name) => !isSafeRedirectPath(oauthConfig[name]));

  if (key !== undefined) {
    throw new TypeError(`config.oauth requires ${key} to be a path of the site that isSafeRedirectPath() takes`);
  }

  if (!isAllowedTarget(oauthConfig.successPath, { oauth: oauthConfig })) {
    throw new TypeError('config.oauth requires successPath outside signInSection');
  }
}

export function findProvider(oauthConfig, id) {
  return oauthConfig.providers.find((provider) => provider.id === id) ?? null;
}

// A Mini App proves the Telegram id alone. Each of its sign-ins writes the email of the identity it shares with the
// record, as none: a record that reads one would lose it, and a confirmed email decides the admin grant and the merges.
function assertMiniApp(oauthConfig) {
  const { miniApp } = oauthConfig;

  if (miniApp === null) {
    return false;
  }

  if (!isObject(miniApp) || findUnknownKey(miniApp, MINI_APP_KEYS) !== undefined) {
    throw new TypeError(`config.oauth requires miniApp to be null or { ${MINI_APP_KEYS.join(', ')} }`);
  }

  assertDurations(miniApp, MINI_APP_DURATION_KEYS, 'config.oauth.miniApp');

  const provider = findProvider(oauthConfig, miniApp.providerId);

  if (provider === null) {
    throw new TypeError(`config.oauth.miniApp requires providerId to name a provider of config.oauth, got "${miniApp.providerId}"`);
  }

  if (EMAIL_CLAIMS.some((claim) => provider.claims[claim] !== undefined)) {
    throw new TypeError(`config.oauth.miniApp names the provider "${provider.id}", whose claims read an email: a sign-in through the Mini App carries none, and would clear the email of the identity both share`);
  }

  return true;
}

// A deep link is compared as it is written: one the app spells otherwise is not the one it registered.
function assertNative({ native }) {
  if (!isObject(native) || findUnknownKey(native, NATIVE_KEYS) !== undefined) {
    throw new TypeError(`config.oauth requires native to be { ${NATIVE_KEYS.join(', ')} }`);
  }

  const { redirectUris } = native;
  const isList = isArray(redirectUris)
    && redirectUris.every((uri) => isNativeRedirectUri(uri))
    && unique(redirectUris).length === redirectUris.length;

  if (!isList) {
    throw new TypeError('config.oauth.native requires redirectUris to be a list of distinct deep links that isNativeRedirectUri() takes');
  }

  assertDurations(native, NATIVE_DURATION_KEYS, 'config.oauth.native');

  return true;
}

function isBundleId(value) {
  return isString(value) && value.length <= CLIENT_ID_MAX_LENGTH && BUNDLE_ID_REGEXP.test(value);
}

// Every signing credential of the record, which signs the client secret of an app too.
export function hasSigningKey(provider) {
  return isSignedSecret(provider) && SIGNING_CREDENTIALS.every((key) => isNonEmptyString(provider[key]));
}

// The apps of the sheet of Sign in with Apple are more clients of one record, whose key signs the secret of each.
function assertAppleNative(oauthConfig) {
  const { appleNative } = oauthConfig;

  if (!isObject(appleNative) || findUnknownKey(appleNative, APPLE_NATIVE_KEYS) !== undefined) {
    throw new TypeError(`config.oauth requires appleNative to be { ${APPLE_NATIVE_KEYS.join(', ')} }`);
  }

  const { providerId, bundleIds } = appleNative;
  const isList = isArray(bundleIds)
    && bundleIds.every((bundleId) => isBundleId(bundleId))
    && unique(bundleIds).length === bundleIds.length;

  if (!isList) {
    throw new TypeError('config.oauth.appleNative requires bundleIds to be a list of distinct bundle ids, such as com.example.app: letters, digits and "-" in parts parted by dots');
  }

  // No app, no sign-in of an app: a config without the record of Apple has none.
  if (!bundleIds.length) {
    return false;
  }

  const provider = findProvider(oauthConfig, providerId);

  if (!isSignedSecret(provider)) {
    throw new TypeError(`config.oauth.appleNative requires providerId to name a provider of config.oauth that signs its client secret, got "${providerId}"`);
  }

  const names = toCredentialEnvNames(provider.id);

  if (!hasSigningKey(provider)) {
    throw new TypeError(`config.oauth.appleNative lists bundle ids without the key that signs the client secret of an app: set ${names.teamId}, ${names.keyId} and ${names.privateKey}`);
  }

  // The sheet of an app gets a code for its bundle id alone, and the route of an app checks no state and no nonce.
  if (bundleIds.includes(provider.clientId)) {
    throw new TypeError(`config.oauth.appleNative lists the client id of the site, ${names.clientId}, among the bundle ids of the apps: it takes the bundle id of an app alone`);
  }

  return true;
}

// At the start of the auth routes: a provider set up wrong would show itself only to the first user it fails.
export function assertOauthConfig(oauthConfig) {
  if (!isObject(oauthConfig) || !isArray(oauthConfig.providers)) {
    throw new TypeError('assertOauthConfig(oauthConfig) requires config.oauth with its list of providers');
  }

  assertDurations(oauthConfig, DURATION_KEYS, 'config.oauth');
  assertPaths(oauthConfig);
  oauthConfig.providers.forEach((provider, index) => assertProvider(provider, describeProvider(provider, index)));
  assertUniqueIds(oauthConfig.providers);
  assertMiniApp(oauthConfig);
  assertNative(oauthConfig);
  assertAppleNative(oauthConfig);

  return true;
}

// The secret of the client: the text env gives, or the key that signs one for each call.
export function hasClientSecret(provider) {
  return isSignedSecret(provider)
    ? hasSigningKey(provider)
    : isNonEmptyString(provider?.clientSecret);
}

function isEnabled(provider) {
  return isNonEmptyString(provider?.clientId) && hasClientSecret(provider);
}

export function listEnabledProviders(oauthConfig) {
  return oauthConfig.providers.filter((provider) => isEnabled(provider));
}

export function findEnabledProvider(oauthConfig, id) {
  const provider = findProvider(oauthConfig, id);

  return isEnabled(provider)
    ? provider
    : null;
}

function assertEnabledProvider(provider, signature) {
  if (!isObject(provider) || !isEnabled(provider)) {
    throw new TypeError(`${signature} requires the record of a provider with both credentials`);
  }

  return true;
}

export function toCodeChallenge(verifier) {
  if (!isString(verifier) || !CODE_VERIFIER_REGEXP.test(verifier)) {
    throw new TypeError(`toCodeChallenge(verifier) requires a verifier of RFC 7636: ${CODE_VERIFIER_MIN_LENGTH} to ${CODE_VERIFIER_MAX_LENGTH} characters of A-Z, a-z, 0-9, ".", "_", "~" and "-"`);
  }

  return sha256(verifier, CHALLENGE_ENCODING);
}

function isPkce(provider) {
  return provider.isPkceSupported !== false;
}

// The S256 of the verifier binds the code to its flow: as the challenge of PKCE, or as the nonce the id_token of a
// provider without PKCE carries back, which the verifier of the flow cookie alone reproduces.
function readBindingParams(provider, challenge) {
  return isPkce(provider)
    ? { code_challenge: challenge, code_challenge_method: CHALLENGE_METHOD }
    : { nonce: challenge };
}

// The parameters of the flow go last and replace any of the same name: RFC 7636 S256, a verifier of 43 characters.
export function createAuthorization(provider, { redirectUri } = {}) {
  assertEnabledProvider(provider, AUTHORIZATION_SIGNATURE);

  if (!isWebUrl(redirectUri)) {
    throw new TypeError(`${AUTHORIZATION_SIGNATURE} requires redirectUri, the address of its callback`);
  }

  const state = randomToken();
  const verifier = randomToken();
  const url = new URL(provider.authorizationUrl);
  const params = compact({
    ...provider.authorizationParams,
    response_type: RESPONSE_TYPE,
    client_id: provider.clientId,
    redirect_uri: redirectUri,
    scope: provider.scope,
    state,
    response_mode: provider.responseMode,
    ...readBindingParams(provider, toCodeChallenge(verifier)),
  });

  Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, value));
  url.search = url.searchParams.toString().replaceAll(FORM_SPACE, QUERY_SPACE);

  return { url: url.href, state, verifier };
}

function toServiceName(provider) {
  return `${SERVICE_PREFIX}${provider.id}`;
}

function describeCall(provider, url = provider.tokenUrl) {
  return {
    service: toServiceName(provider),
    method: HTTP_METHOD.POST,
    url: maskUrl(url),
  };
}

// A JWT for each call, signed for the client it authenticates: its iat is the clock of the call.
function signClientSecret(provider, clientId) {
  const { audience, ttl } = provider.clientSecretJwt;
  const issuedAt = toUnixSeconds(nowUtc());

  return signJwt({
    iss: provider.teamId,
    iat: issuedAt,
    exp: issuedAt + convertStringToSeconds(ttl),
    aud: audience,
    sub: clientId,
  }, {
    algorithm: JWT_ALGORITHM.ES256,
    key: decodeSigningKey(provider.privateKey, JWT_ALGORITHM.ES256),
    keyId: provider.keyId,
  });
}

// The client a call authenticates as: the one of the record, or an app of its team, whose secret the same key signs.
function readClientCredentials(provider, clientId = provider.clientId) {
  return {
    clientId,
    clientSecret: isSignedSecret(provider)
      ? signClientSecret(provider, clientId)
      : provider.clientSecret,
  };
}

function readClientHeaders(provider, client) {
  return {
    [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
    [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED,
    ...(provider.clientAuthentication === CLIENT_AUTHENTICATION.BASIC && {
      [HEADER.AUTHORIZATION]: toBasicCredentials(client.clientId, client.clientSecret),
    }),
  };
}

function writeClientFields(provider, client) {
  return {
    client_id: client.clientId,
    ...(provider.clientAuthentication === CLIENT_AUTHENTICATION.POST && { client_secret: client.clientSecret }),
  };
}

// The code of an app has no redirect_uri, and a provider without PKCE takes no verifier.
function writeTokenForm(provider, {
  client,
  code,
  verifier,
  redirectUri,
}) {
  return new URLSearchParams(compact({
    grant_type: GRANT_TYPE,
    code,
    redirect_uri: redirectUri,
    code_verifier: isPkce(provider)
      ? verifier
      : null,
    ...writeClientFields(provider, client),
  })).toString();
}

// Its key holds no "auth": a key with it is hidden in every log line and alert.
function readProviderError(value) {
  return isString(value) && value.length <= OAUTH_ERROR_MAX_LENGTH && OAUTH_ERROR_REGEXP.test(value)
    ? value
    : undefined;
}

function hasErrorMember(answer) {
  return answer !== null && answer.error !== undefined && answer.error !== null;
}

function toInvalidAnswer(details, check) {
  return toUpstreamAppError(new UpstreamError(UPSTREAM_FAILURE.INVALID_ANSWER, { ...details, check }));
}

// A token endpoint may refuse with a 200 and an "error" member (Telegram does).
function toRefusal(details) {
  return isSuccessStatus(details.status)
    ? new UpstreamError(UPSTREAM_FAILURE.INVALID_ANSWER, { ...details, check: CHECK.ERROR })
    : new UpstreamError(UPSTREAM_FAILURE.STATUS, details);
}

function readTokenAnswer(call, { status, text, durationMs }) {
  const answer = parseJsonObject(text);
  const details = {
    ...call,
    status,
    durationMs,
    providerError: readProviderError(answer?.error),
  };

  // The code is spent, expired or not ours: the user signs in again, and the failure is no fault to alert on.
  if (answer?.error === INVALID_GRANT) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, { cause: toRefusal(details) });
  }

  if (!isSuccessStatus(status) || hasErrorMember(answer)) {
    throw toUpstreamAppError(toRefusal(details));
  }

  if (answer === null) {
    throw toInvalidAnswer(details, CHECK.JSON);
  }

  return { answer, details };
}

function readJwtClaims(token) {
  const parts = isString(token)
    ? token.split(JWT_SEPARATOR)
    : [];

  return parts.length === JWT_PART_COUNT && parts.every((part) => isBase64Url(part))
    ? parseJsonObject(decodeBase64Url(parts[JWT_PAYLOAD_INDEX]).toString(UTF8))
    : null;
}

// Telegram writes the id of its bot, the audience, as a number.
function toClaimText(value) {
  return isString(value) || isNumber(value)
    ? String(value)
    : null;
}

// A list may name other audiences only for a token issued to this client, which azp says (OIDC Core 3.1.3.7).
function isAudience({ aud, azp }, clientId) {
  if (!isArray(aud)) {
    return toClaimText(aud) === clientId;
  }

  const audiences = aud.map((item) => toClaimText(item));

  return audiences.includes(clientId) && (audiences.every((item) => item === clientId) || toClaimText(azp) === clientId);
}

function isAuthorizedParty(azp, clientId) {
  return azp === undefined || toClaimText(azp) === clientId;
}

function findFailedCheck(provider, claims, clientId) {
  if (claims === null) {
    return CHECK.ID_TOKEN;
  }

  if (!provider.issuers.includes(claims.iss)) {
    return CHECK.ISSUER;
  }

  if (!isAudience(claims, clientId)) {
    return CHECK.AUDIENCE;
  }

  if (!isAuthorizedParty(claims.azp, clientId)) {
    return CHECK.AUTHORIZED_PARTY;
  }

  return isFuture(fromUnixSeconds(claims.exp))
    ? null
    : CHECK.EXPIRY;
}

// No signature: the id_token comes straight from the token endpoint over TLS (OIDC Core 3.1.3.7), for the client that
// exchanged the code.
function readIdTokenClaims(provider, { answer, details }, clientId) {
  const claims = readJwtClaims(answer.id_token);
  const failedCheck = findFailedCheck(provider, claims, clientId);

  if (failedCheck !== null) {
    throw toInvalidAnswer(details, failedCheck);
  }

  return claims;
}

// A nonce of another value is a code of another flow, as invalid_grant is for PKCE, and so is none at all: whoever starts
// a flow can take the nonce out of its authorization request. Neither is a fault to alert on.
function assertNonce(claims, nonce) {
  if (nonce !== null && !(isString(claims.nonce) && timingSafeEqual(claims.nonce, nonce))) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, { cause: { check: CHECK.NONCE } });
  }

  return true;
}

// What revokes the grant of a deleted user: the refresh token of the exchange and the client it was issued to. A token
// that would not fit its column keeps nothing, as none does.
function readGrant(provider, answer, clientId) {
  const token = answer.refresh_token;
  const isKept = provider.revocationUrl !== undefined
    && isHeaderToken(token)
    && token.length <= GRANT_TOKEN_MAX_LENGTH;

  return isKept
    ? { clientId, refreshToken: token }
    : null;
}

async function redeemCode(provider, {
  client,
  code,
  verifier = null,
  redirectUri = null,
  nonce = null,
}) {
  const { config } = getContext();
  const result = await fetchUpstream(provider.tokenUrl, {
    service: toServiceName(provider),
    method: HTTP_METHOD.POST,
    headers: readClientHeaders(provider, client),
    body: writeTokenForm(provider, {
      client,
      code,
      verifier,
      redirectUri,
    }),
    timeout: config.oauth.timeout,
    secrets: compact([client.clientSecret, code, verifier]),
  });
  const answered = readTokenAnswer(describeCall(provider), result);
  const claims = readIdTokenClaims(provider, answered, client.clientId);

  assertNonce(claims, nonce);

  return { claims, grant: readGrant(provider, answered.answer, client.clientId) };
}

// Resolves with { claims, grant }: the claims of the id_token, and the grant a deleted user's revocation needs, or null.
// invalid_grant in any status and a nonce of another flow are AUTHENTICATION_ERROR; any other refusal and an answer that
// fails a check is UPSTREAM_ERROR with an UpstreamError that names the call, its status and the check.
export async function exchangeCode(provider, { code, verifier, redirectUri } = {}) {
  assertEnabledProvider(provider, EXCHANGE_SIGNATURE);

  if (![code, verifier, redirectUri].every((value) => isNonEmptyString(value))) {
    throw new TypeError(`${EXCHANGE_SIGNATURE} requires the code of the callback, the verifier of its flow and the redirectUri of its authorization`);
  }

  // The verifier comes from a cookie the browser may forge: one no flow of ours wrote binds no nonce, as a provider
  // with PKCE refuses it.
  if (!isPkce(provider) && !CODE_VERIFIER_REGEXP.test(verifier)) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, { cause: { check: CHECK.NONCE } });
  }

  return redeemCode(provider, {
    client: readClientCredentials(provider),
    code,
    verifier,
    redirectUri,
    nonce: isPkce(provider)
      ? null
      : toCodeChallenge(verifier),
  });
}

// The code the sheet of an app got for that app, which it exchanges as that app: no redirect, no PKCE and no nonce of a
// flow of ours; the id_token is for that app, and so is its grant.
export async function exchangeAppCode(provider, { code, clientId } = {}) {
  if (!hasSigningKey(provider)) {
    throw new TypeError(`${APP_EXCHANGE_SIGNATURE} requires the record of a provider with the key that signs its client secret`);
  }

  if (!isNonEmptyString(code) || !isBundleId(clientId)) {
    throw new TypeError(`${APP_EXCHANGE_SIGNATURE} requires the code the app got and its bundle id`);
  }

  return redeemCode(provider, { client: readClientCredentials(provider, clientId), code });
}

// RFC 7009 §2.2: a token revoked now and one that was no longer valid both answer 200. Another status rejects with
// UPSTREAM_ERROR, whose UpstreamError names the OAuth error of the answer.
export async function revokeGrant(provider, { clientId, token } = {}) {
  if (!isObject(provider) || !isSecureWebUrl(provider.revocationUrl) || !hasClientSecret(provider)) {
    throw new TypeError(`${REVOKE_SIGNATURE} requires the record of a provider with a revocationUrl and the secret of its client`);
  }

  if (!isNonEmptyString(clientId) || !isNonEmptyString(token)) {
    throw new TypeError(`${REVOKE_SIGNATURE} requires the client the token was issued to and the token`);
  }

  const { config } = getContext();
  const client = readClientCredentials(provider, clientId);
  const call = describeCall(provider, provider.revocationUrl);
  const result = await fetchUpstream(provider.revocationUrl, {
    service: call.service,
    method: call.method,
    headers: readClientHeaders(provider, client),
    body: new URLSearchParams({ token, token_type_hint: TOKEN_TYPE_HINT, ...writeClientFields(provider, client) }).toString(),
    timeout: config.oauth.timeout,
    secrets: [client.clientSecret, token],
  });

  if (isSuccessStatus(result.status)) {
    return true;
  }

  throw toUpstreamAppError(new UpstreamError(UPSTREAM_FAILURE.STATUS, {
    ...call,
    status: result.status,
    durationMs: result.durationMs,
    providerError: readProviderError(parseJsonObject(result.text)?.error),
  }));
}

function readClaim(claims, name) {
  return name === undefined
    ? undefined
    : getPath(claims, [name]);
}

function readSubject(provider, value) {
  if (isNonNegativeInteger(value)) {
    return String(value);
  }

  if (isString(value) && value.length <= SUBJECT_MAX_LENGTH && SUBJECT_REGEXP.test(value)) {
    return value;
  }

  throw toInvalidAnswer(describeCall(provider), CHECK.SUBJECT);
}

// The first listed claim that gives a name wins: Google may give a given_name of emoji beside a usable name.
function readName(claims, names) {
  const list = names === undefined
    ? []
    : [names].flat();

  return list
    .map((name) => toValidPersonName(readClaim(claims, name)))
    .find((name) => name !== null) ?? null;
}

// The picture is copied from what its address gives.
export function toValidPictureUrl(value) {
  return isString(value) && value.length <= URL_MAX_LENGTH && isSecureWebUrl(value)
    ? value
    : null;
}

export function listPictureUrls(provider, { pictureUrl, size } = {}) {
  if (!isObject(provider) || toValidPictureUrl(pictureUrl) === null || !isPositiveInteger(size)) {
    throw new TypeError(`${PICTURE_URLS_SIGNATURE} requires the record of a provider, the address of the picture its profile gives and the size in pixels`);
  }

  if (provider.pictureSize === undefined) {
    return [pictureUrl];
  }

  const { pattern, replacement } = provider.pictureSize;
  const sizedReplacement = replacement.replaceAll(SIZE_PLACEHOLDER, String(size));

  // A function, not the text: "$&" or "$1" in a text given to replace() is a pattern.
  const resized = pictureUrl.replace(new RegExp(pattern), () => sizedReplacement);

  return resized === pictureUrl || toValidPictureUrl(resized) === null
    ? [pictureUrl]
    : [resized, pictureUrl];
}

// The claims are kept as they came, for the profile of the identity. A name given beside them, as Apple posts one with
// the code of the first consent and the sheet of an app hands one over, fills only what the claims leave empty: nobody
// signs it.
export function readProviderProfile(provider, claims, { firstName = null, lastName = null } = {}) {
  if (!isObject(provider?.claims) || !isObject(claims)) {
    throw new TypeError('readProviderProfile(provider, claims, { firstName, lastName }) requires the record of a provider and the claims exchangeCode() gave');
  }

  const email = toValidEmail(readClaim(claims, provider.claims.email));
  const isVerified = readClaim(claims, provider.claims.isEmailVerified);

  return {
    subject: readSubject(provider, readClaim(claims, provider.claims.subject)),
    email,
    isEmailVerified: email !== null && (isVerified === true || isVerified === 'true'),
    firstName: readName(claims, provider.claims.firstName) ?? toValidPersonName(firstName),
    lastName: readName(claims, provider.claims.lastName) ?? toValidPersonName(lastName),
    pictureUrl: toValidPictureUrl(readClaim(claims, provider.claims.picture)),
    claims,
  };
}

function readFormPath(value, path) {
  return path === undefined
    ? null
    : getPath(value, path);
}

// The name a provider posts beside its code, as JSON in a field of the form of its callback, read by the paths of its
// record: { firstName, lastName }, each a name or null. Null for a provider that posts none and for a field that is no
// JSON object.
export function readFormName(provider, form) {
  if (!isObject(provider)) {
    throw new TypeError('readFormName(provider, form) requires the record of a provider and the form its callback took');
  }

  const { formName } = provider;
  const value = formName === undefined
    ? null
    : parseJsonObject(form?.[formName.field]);

  if (value === null) {
    return null;
  }

  return {
    firstName: toValidPersonName(readFormPath(value, formName.firstName)),
    lastName: toValidPersonName(readFormPath(value, formName.lastName)),
  };
}
