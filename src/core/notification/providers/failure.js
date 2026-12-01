import { findUpstreamError, isSuccessStatus } from '#core/http/index.js';
import { CHANNEL_FAILURE, TLS_FAILURE_CODES } from '#core/notification/channels/failure.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import {
  isNonEmptyString,
  isNumber,
  parseJsonObject,
  toNumber,
} from '#utils/type.js';

const SERVER_ERROR_MIN = 500;

// The socket never reached the provider, so not one byte of the message went: the next provider may send it at once. The
// connect deadline of fetch(), 10 s, ends before the socket and its TLS are up.
const UNREACHED_CODES = Object.freeze(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const CODE_REASON_PREFIX = 'code-';

export const PROVIDER_FAILURE_REASON = Object.freeze({
  AUTH: 'auth',
  TLS: 'tls',
  RATE_LIMITED: 'rate-limited',
  UNAVAILABLE: 'unavailable',
  UNREACHED: 'unreached',
  TIMEOUT: 'timeout',
  INTERRUPTED: 'interrupted',
  ADDRESS: 'address',
});

// A provider answered and did not take the message: its status and its own code tell why, never its text, which may
// quote the recipient or the message.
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

// The code a provider puts into the answer of a refusal, as a number: an API may write it as text or as a number.
export function readProviderCode(answer, key) {
  const value = toNumber(answer?.[key]);

  return isNumber(value)
    ? value
    : null;
}

// The JSON of a success, or a ProviderRefusal with the status and the code the answer names under codeKey.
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

// A refusal of the server itself (a limit, a fault) is temporary: another provider or a later attempt may send it.
export function classifyServerRefusal(refusal) {
  return {
    kind: CHANNEL_FAILURE.TEMPORARY,
    reason: refusal.status === HTTP_STATUS.TOO_MANY_REQUESTS
      ? PROVIDER_FAILURE_REASON.RATE_LIMITED
      : PROVIDER_FAILURE_REASON.UNAVAILABLE,
  };
}

// What a person must fix: the credentials, or what the code of the answer names.
export function classifyAppRefusal(refusal) {
  return {
    kind: CHANNEL_FAILURE.REFUSED,
    reason: refusal.status === HTTP_STATUS.UNAUTHORIZED
      ? PROVIDER_FAILURE_REASON.AUTH
      : `${CODE_REASON_PREFIX}${refusal.providerCode ?? refusal.status}`,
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

// A failure of the way there, the same for every provider. Only one that never reached it is surely unsent: after a
// deadline or a connection cut mid-way the provider may have taken the message, and no other provider repeats it at once.
export function classifyWayFailure(error) {
  const upstreamError = findUpstreamError(error);

  if (upstreamError === null) {
    return { kind: CHANNEL_FAILURE.TEMPORARY, reason: null };
  }

  if (upstreamError.reason === UPSTREAM_FAILURE.INVALID_URL) {
    return { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.ADDRESS };
  }

  if (upstreamError.reason === UPSTREAM_FAILURE.TIMEOUT) {
    return { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.TIMEOUT };
  }

  return upstreamError.reason === UPSTREAM_FAILURE.NETWORK && isNonEmptyString(upstreamError.code)
    ? readNetworkKind(upstreamError.code)
    : { kind: CHANNEL_FAILURE.UNKNOWN, reason: PROVIDER_FAILURE_REASON.INTERRUPTED };
}
