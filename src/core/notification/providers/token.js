import { createAccessTokenCache } from '#core/http/access-token.js';
import { fetchUpstream, findUpstreamError, isSuccessStatus } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  classifyServerRefusal,
  classifyWayFailure,
  PROVIDER_FAILURE_REASON,
  ProviderRefusal,
  readProviderCode,
} from '#core/notification/providers/failure.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { convertStringToMs } from '#utils/date.js';
import {
  isFunction,
  isNonEmptyString,
  isNumber,
  isObject,
  isString,
  parseJsonObject,
  toNumber,
} from '#utils/type.js';

const SECONDS_UNIT = 's';

// The grant itself refused: the credentials need a person.
const CREDENTIALS_REFUSED_STATUSES = Object.freeze([HTTP_STATUS.BAD_REQUEST, HTTP_STATUS.UNAUTHORIZED]);

// expires_in is only RECOMMENDED by RFC 6749 §5.1.
function readTokenLifeMs(expiresIn, config) {
  const seconds = toNumber(expiresIn);

  return isNumber(seconds) && seconds > 0
    ? convertStringToMs(`${seconds}${SECONDS_UNIT}`)
    : convertStringToMs(config.notification.defaultTokenLife);
}

function assertTokenRequest(request) {
  const isValid = isObject(request)
    && isNonEmptyString(request.provider)
    && isNonEmptyString(request.service)
    && isString(request.body)
    && (request.headers === undefined || isObject(request.headers));

  if (!isValid) {
    throw new TypeError('fetchProviderToken({ provider, service, url, headers, body, secrets, codeKey }, config) requires the provider, the service of its token call and the grant as the text of a form');
  }

  return request;
}

export async function fetchProviderToken(request, config) {
  const {
    provider,
    service,
    url,
    headers = {},
    body,
    secrets = [],
    codeKey = null,
  } = assertTokenRequest(request);
  const answer = await fetchUpstream(url, {
    service,
    method: HTTP_METHOD.POST,
    headers: {
      [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED,
      [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
      ...headers,
    },
    body,
    timeout: config.notification.channelTimeout,
    secrets,
  });
  const parsed = parseJsonObject(answer.text);

  if (!isSuccessStatus(answer.status) || !isNonEmptyString(parsed?.access_token)) {
    throw new ProviderRefusal({
      provider,
      status: answer.status,
      providerCode: codeKey === null
        ? null
        : readProviderCode(parsed, codeKey),
      isTokenCall: true,
    });
  }

  return { token: parsed.access_token, expiresInMs: readTokenLifeMs(parsed.expires_in, config) };
}

// One token for each set of settings, which fetchToken(settings, config) gets: a process that sends for one account of
// a provider keeps one token of it.
export function createTokenCaches(fetchToken) {
  if (!isFunction(fetchToken)) {
    throw new TypeError('createTokenCaches(fetchToken) requires a function of the settings and the config that fetches a token');
  }

  const caches = new WeakMap();

  function readTokenCache(settings, config) {
    if (!caches.has(settings)) {
      const refreshMarginMs = convertStringToMs(config.notification.tokenRefreshMargin);

      caches.set(settings, createAccessTokenCache(() => fetchToken(settings, config), { refreshMarginMs }));
    }

    return caches.get(settings);
  }

  return readTokenCache;
}

export function isTokenFailure(error, service) {
  return error instanceof ProviderRefusal
    ? error.isTokenCall
    : findUpstreamError(error)?.service === service;
}

// A token call carries no message: past a refused grant, whatever became of it, even a deadline, the next provider may
// send the message at once.
export function classifyTokenFailure(error) {
  if (error instanceof ProviderRefusal) {
    return CREDENTIALS_REFUSED_STATUSES.includes(error.status)
      ? { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.AUTH }
      : classifyServerRefusal(error);
  }

  const failure = classifyWayFailure(error);

  return failure.kind === CHANNEL_FAILURE.UNKNOWN
    ? { kind: CHANNEL_FAILURE.TEMPORARY, reason: failure.reason }
    : failure;
}
