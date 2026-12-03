import { readCookieBase } from '#core/auth/cookie.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { convertStringToWholeSeconds } from '#utils/date.js';
import {
  decodeBase64Url,
  decodeUrlComponent,
  encodeBase64Url,
  isBase64Url,
} from '#utils/encoding.js';
import { readCookie } from '#utils/header.js';
import { isUuid } from '#utils/id.js';
import { isToken, TOKEN_LENGTH } from '#utils/random.js';
import { cutAddressTail } from '#utils/string.js';
import { isNonEmptyString, isString } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';

const MODE = Object.freeze({
  LOGIN: 'login',
  LINK: 'link',
  NATIVE: 'native',
});

// Neither base64url nor a UUID holds a dot. A link names its session in a fourth part, a native sign-in the code
// challenge of its app.
const STATE_SEPARATOR = '.';
const LOGIN_PART_COUNT = 3;
const BOUND_PART_COUNT = 4;

const PATH_SEPARATOR = '/';
const UTF8 = 'utf8';

// Query parameters of the page a sign-in ends on and of the deep link of a native one: the frontend and the app read them.
const AUTH_ERROR_PARAM = 'authError';
const LINKED_PARAM = 'linked';
const CODE_PARAM = 'code';

const SET_SIGNATURE = 'setFlowCookies(reply, { path, state, verifier, sid, codeChallenge, target })';
const SUCCESS_SIGNATURE = 'toSuccessLocation(config, { target, linkedProviderId })';
const NATIVE_SIGNATURE = 'toNativeLocation(config, { target, code })';

// A path as the page may read it: escapes decoded, an escaped "/" a separator too, in any case. An escape that does not
// decode makes no path of the site.
function readSegments(path) {
  const segments = cutAddressTail(path).split(PATH_SEPARATOR).map((segment) => decodeUrlComponent(segment));

  return segments.includes(null)
    ? null
    : segments.join(PATH_SEPARATOR).toLowerCase().split(PATH_SEPARATOR);
}

function isInSection(path, section) {
  const segments = readSegments(path);
  const sectionSegments = readSegments(section);

  if (segments === null || sectionSegments === null) {
    return true;
  }

  // "/auth/" names the same section as "/auth".
  const ownSegments = sectionSegments.at(-1) === ''
    ? sectionSegments.slice(0, -1)
    : sectionSegments;

  return ownSegments.every((segment, index) => segments[index] === segment);
}

// After the sign-in a target inside its own pages would end the session again or come back to the sign-in.
export function isAllowedTarget(target, config) {
  return isSafeRedirectPath(target) && !isInSection(target, config.oauth.signInSection);
}

// A native sign-in hands its code to a deep link of config.oauth.native alone, spelled exactly as it is written there.
// Total for any value: a query its schema has refused is read too.
export function isNativeTarget(target, config) {
  return isString(target) && config.oauth.native.redirectUris.includes(target);
}

function readCookieAttributes(config, path) {
  return { ...readCookieBase(config.app), httpOnly: true, path };
}

function toModeParts({ sid, codeChallenge }) {
  if (sid !== null) {
    return [MODE.LINK, sid];
  }

  return codeChallenge === null
    ? [MODE.LOGIN]
    : [MODE.NATIVE, codeChallenge];
}

function writeState(state, verifier, mode) {
  return [state, verifier, ...toModeParts(mode)].join(STATE_SEPARATOR);
}

function isMode({ sid, codeChallenge }) {
  if (sid !== null) {
    return isUuid(sid) && codeChallenge === null;
  }

  return codeChallenge === null || isToken(codeChallenge);
}

// For the start of a sign-in, on the path of its callback alone: a browser sends them nowhere else. A sign-in or a link
// without a target that is allowed clears the one of an earlier attempt, so that it does not outlive that attempt; a
// native sign-in carries the deep link its handler has checked.
export function setFlowCookies(reply, {
  path,
  state,
  verifier,
  sid = null,
  codeChallenge = null,
  target = null,
} = {}) {
  const mode = { sid, codeChallenge };

  if (!isNonEmptyString(path) || !isBase64Url(state) || !isBase64Url(verifier) || !isMode(mode)) {
    throw new TypeError(`${SET_SIGNATURE} requires the path of the callback, a state and a verifier in base64url, and as sid the UUID of a session or null, as codeChallenge ${TOKEN_LENGTH} characters of base64url or null, not both`);
  }

  const { config } = reply.server;
  const isNative = codeChallenge !== null;

  if (isNative && !isNativeTarget(target, config)) {
    throw new TypeError(`${SET_SIGNATURE} requires a native sign-in to target a deep link of config.oauth.native.redirectUris`);
  }

  const attributes = readCookieAttributes(config, path);
  const options = { ...attributes, maxAge: convertStringToWholeSeconds(config.oauth.stateTtl) };

  reply.setCookie(COOKIE.OAUTH_STATE, writeState(state, verifier, mode), options);

  if (isNative || isAllowedTarget(target, config)) {
    reply.setCookie(COOKIE.OAUTH_REDIRECT, encodeBase64Url(target), options);
  } else {
    reply.clearCookie(COOKIE.OAUTH_REDIRECT, attributes);
  }

  return true;
}

function readBoundMode(mode, value) {
  if (mode === MODE.LINK && isUuid(value)) {
    return { sid: value, codeChallenge: null };
  }

  return mode === MODE.NATIVE && isToken(value)
    ? { sid: null, codeChallenge: value }
    : null;
}

function readMode(parts) {
  const [, , mode, value] = parts;

  if (parts.length === LOGIN_PART_COUNT && mode === MODE.LOGIN) {
    return { sid: null, codeChallenge: null };
  }

  return parts.length === BOUND_PART_COUNT
    ? readBoundMode(mode, value)
    : null;
}

function parseState(value) {
  const parts = isString(value)
    ? value.split(STATE_SEPARATOR)
    : [];
  const [state, verifier] = parts;
  const mode = readMode(parts);

  return mode !== null && isBase64Url(state) && isBase64Url(verifier)
    ? { state, verifier, ...mode }
    : null;
}

function toAllowedTarget(target, config) {
  return isAllowedTarget(target, config)
    ? target
    : null;
}

function toNativeTarget(target, config) {
  return isNativeTarget(target, config)
    ? target
    : null;
}

// Checked again on the way back: the cookie is the browser's to change.
function readTarget(value, flow, config) {
  const bytes = decodeBase64Url(value);

  if (bytes === null) {
    return null;
  }

  const target = bytes.toString(UTF8);

  return flow.codeChallenge === null
    ? toAllowedTarget(target, config)
    : toNativeTarget(target, config);
}

// Null without a flow that parses, and for a native one without the deep link it started with: its code would have
// nowhere to go. A target that does not parse leaves a sign-in or a link without one.
export function readFlowCookies(request) {
  const header = request.headers[HEADER.COOKIE];
  const flow = parseState(readCookie(header, COOKIE.OAUTH_STATE));

  if (flow === null) {
    return null;
  }

  const target = readTarget(readCookie(header, COOKIE.OAUTH_REDIRECT), flow, request.server.config);

  return flow.codeChallenge !== null && target === null
    ? null
    : { ...flow, target };
}

// The flow is read once: both cookies are cleared whatever comes next, a failure included, which the cookies on the reply
// go out with.
export function takeFlowCookies(request, reply, { path } = {}) {
  if (!isNonEmptyString(path)) {
    throw new TypeError('takeFlowCookies(request, reply, { path }) requires the path of the callback the cookies were set on');
  }

  const flow = readFlowCookies(request);
  const attributes = readCookieAttributes(reply.server.config, path);

  [COOKIE.OAUTH_STATE, COOKIE.OAUTH_REDIRECT].forEach((name) => reply.clearCookie(name, attributes));

  return flow;
}

// The URL writes what a Location header takes.
function toLocation(address, params) {
  const url = new URL(address);

  Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, value));

  return url.href;
}

// Joined, then parsed: a path stays on the host of the app.
function toSiteLocation(config, path, params) {
  return toLocation(`${config.app.url}${path}`, params);
}

export function toSuccessLocation(config, { target = null, linkedProviderId = null } = {}) {
  if ((target !== null && !isAllowedTarget(target, config)) || (linkedProviderId !== null && !isNonEmptyString(linkedProviderId))) {
    throw new TypeError(`${SUCCESS_SIGNATURE} requires a target that isAllowedTarget() takes or null, and the id of the linked provider or null`);
  }

  const params = linkedProviderId === null
    ? {}
    : { [LINKED_PARAM]: linkedProviderId };

  return toSiteLocation(config, target ?? config.oauth.successPath, params);
}

export function toNativeLocation(config, { target, code } = {}) {
  if (!isNativeTarget(target, config) || !isNonEmptyString(code)) {
    throw new TypeError(`${NATIVE_SIGNATURE} requires a deep link of config.oauth.native.redirectUris and the code of the sign-in`);
  }

  return toLocation(target, { [CODE_PARAM]: code });
}

// A native sign-in is told of its failure at its deep link. The callback knows one by its flow cookies, the start by a
// deep link of the query that is allow-listed: the query may be one its schema has refused.
function readNativeTarget(flow, request, config) {
  if (flow !== null) {
    return flow.codeChallenge === null
      ? null
      : flow.target;
  }

  return toNativeTarget(request.query?.redirectUri, config);
}

// A link is made by a user who is signed in: its failure is told on the page it started from. The callback knows a link
// by its flow cookies, the start by its query, which the schema of that route alone turns into a boolean.
function readLinkFlow(flow, request, config) {
  if (flow !== null) {
    return flow.sid === null
      ? null
      : flow;
  }

  return request.query?.link === true
    ? { target: toAllowedTarget(request.query.redirect, config) }
    : null;
}

// The failureLocation of the start and the callback routes: the error handler answers their failures with a redirect here.
export function toFailureLocation(code, request) {
  const { config } = request.server;
  const flow = readFlowCookies(request);
  const nativeTarget = readNativeTarget(flow, request, config);

  if (nativeTarget !== null) {
    return toLocation(nativeTarget, { [AUTH_ERROR_PARAM]: code });
  }

  const link = readLinkFlow(flow, request, config);
  const path = link === null
    ? config.oauth.failurePath
    : link.target ?? config.oauth.successPath;

  return toSiteLocation(config, path, { [AUTH_ERROR_PARAM]: code });
}
