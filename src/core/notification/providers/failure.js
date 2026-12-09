import { findUpstreamError, isSuccessStatus } from '#core/http/index.js';
import { CHANNEL_FAILURE, TLS_FAILURE_CODES } from '#core/notification/channels/failure.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import {
  isArray,
  isNonEmptyString,
  isNumber,
  isObject,
  isString,
  parseJsonObject,
  toNumber,
} from '#utils/type.js';

const SERVER_ERROR_MIN = 500;

// The socket never reached the provider, so not one byte of the message went: the next provider may send it at once. The
// connect deadline of fetch(), 10 s, ends before the socket and its TLS are up.
const UNREACHED_CODES = Object.freeze(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const CODE_REASON_PREFIX = 'code-';

const DETAIL_TYPE_KEY = '@type';

// A code a provider writes as text is a name: anything else may quote the message, and the code goes into the alert.
const NAMED_CODE_REGEXP = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const PROVIDER_FAILURE_REASON = Object.freeze({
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

const REFUSED_WAY_REASONS = Object.freeze({
  [UPSTREAM_FAILURE.INVALID_URL]: PROVIDER_FAILURE_REASON.ADDRESS,
  [UPSTREAM_FAILURE.REFUSED_ADDRESS]: PROVIDER_FAILURE_REASON.PRIVATE_ADDRESS,
  [UPSTREAM_FAILURE.TOO_MANY_REDIRECTS]: PROVIDER_FAILURE_REASON.REDIRECT,
});

// The status and the provider's own code tell why, never its text, which may quote the recipient or the message.
export class ProviderRefusal extends Error {
  constructor({
    provider,
    status,
    providerCode = null,
    isTokenCall = false,
  }) {
    const code = providerCode === null
      ? ''
      : `, code ${providerCode}`;

    super(`${provider} refused the ${isTokenCall ? 'token request' : 'message'}: HTTP ${status}${code}`);
    this.name = 'ProviderRefusal';
    this.provider = provider;
    this.status = status;
    this.providerCode = providerCode;
    this.isTokenCall = isTokenCall;
  }
}

export function readProviderCode(answer, key) {
  const value = toNumber(answer?.[key]);

  return isNumber(value)
    ? value
    : null;
}

// The error of a Google API keeps its details in a list, each named by its type (AIP-193):
// {"error": {"code": 404, "status": "NOT_FOUND", "details": [{"@type": "type.googleapis.com/…", …}]}}.
function findErrorDetail(answer, type) {
  const details = answer?.error?.details;
  const detail = isArray(details)
    ? details.find((item) => isObject(item) && item[DETAIL_TYPE_KEY] === type)
    : undefined;

  return detail ?? null;
}

export function hasErrorDetail(answer, type) {
  return findErrorDetail(answer, type) !== null;
}

export function readErrorDetailCode(answer, { type, key }) {
  const code = findErrorDetail(answer, type)?.[key];

  return isString(code) && NAMED_CODE_REGEXP.test(code)
    ? code
    : null;
}

export function readProviderAnswer(answer, { provider, codeKey }) {
  const parsed = parseJsonObject(answer.text);

  if (!isSuccessStatus(answer.status)) {
    throw new ProviderRefusal({ provider, status: answer.status, providerCode: readProviderCode(parsed, codeKey) });
  }

  return parsed;
}

export function isRefusalByServer(refusal) {
  return refusal.status === HTTP_STATUS.TOO_MANY_REQUESTS || refusal.status >= SERVER_ERROR_MIN;
}

export function classifyServerRefusal(refusal) {
  return {
    kind: CHANNEL_FAILURE.TEMPORARY,
    reason: refusal.status === HTTP_STATUS.TOO_MANY_REQUESTS
      ? PROVIDER_FAILURE_REASON.RATE_LIMITED
      : PROVIDER_FAILURE_REASON.UNAVAILABLE,
  };
}

export function toCodeReason(code) {
  return `${CODE_REASON_PREFIX}${code}`;
}

export function classifyAppRefusal(refusal, { isCodeFirst = false } = {}) {
  const isAuth = refusal.status === HTTP_STATUS.UNAUTHORIZED && !(isCodeFirst && refusal.providerCode !== null);

  return {
    kind: CHANNEL_FAILURE.REFUSED,
    reason: isAuth
      ? PROVIDER_FAILURE_REASON.AUTH
      : toCodeReason(refusal.providerCode ?? refusal.status),
  };
}

function readNetworkKind(code) {
  if (TLS_FAILURE_CODES.includes(code)) {
    return { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.TLS };
  }

  return UNREACHED_CODES.includes(code)
    ? { kind: CHANNEL_FAILURE.TEMPORARY, reason: PROVIDER_FAILURE_REASON.UNREACHED }
    : { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.INTERRUPTED };
}

export function classifyWayFailure(error) {
  const upstreamError = findUpstreamError(error);

  if (upstreamError === null) {
    return { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
  }

  if (Object.hasOwn(REFUSED_WAY_REASONS, upstreamError.reason)) {
    return { kind: CHANNEL_FAILURE.REFUSED, reason: REFUSED_WAY_REASONS[upstreamError.reason] };
  }

  if (upstreamError.reason === UPSTREAM_FAILURE.TIMEOUT) {
    return { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.TIMEOUT };
  }

  return upstreamError.reason === UPSTREAM_FAILURE.NETWORK && isNonEmptyString(upstreamError.code)
    ? readNetworkKind(upstreamError.code)
    : { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.INTERRUPTED };
}
