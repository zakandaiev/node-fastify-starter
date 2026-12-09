import { HTTP_STATUS } from '#enums/http-status.js';
import { singleFlight } from '#utils/async.js';
import { isFunction, isNonEmptyString, isNumber } from '#utils/type.js';

const FLIGHT_KEY = 'token';

const SHORT_LIFE_SHARE = 0.5;

function readLifeMs(expiresInMs, refreshMarginMs) {
  return expiresInMs - Math.min(refreshMarginMs, expiresInMs * SHORT_LIFE_SHARE);
}

function assertIssued(issued) {
  if (!isNonEmptyString(issued?.token) || !isNumber(issued?.expiresInMs) || issued.expiresInMs <= 0) {
    throw new TypeError('fetchToken() of createAccessTokenCache() must resolve with { token, expiresInMs }: a non-empty token and its life in milliseconds above zero');
  }

  return issued;
}

// The life runs from the start of the fetch that got the token, so a slow answer never stretches it.
export function createAccessTokenCache(fetchToken, { refreshMarginMs } = {}) {
  if (!isFunction(fetchToken) || !isNumber(refreshMarginMs) || refreshMarginMs < 0) {
    throw new TypeError('createAccessTokenCache(fetchToken, { refreshMarginMs }) requires a function that fetches a token and the margin in milliseconds, not below zero');
  }

  const state = { token: null, endsAt: 0 };
  const fly = singleFlight();

  async function fetchFresh() {
    const startedAt = performance.now();
    const { token, expiresInMs } = assertIssued(await fetchToken());

    state.token = token;
    state.endsAt = startedAt + readLifeMs(expiresInMs, refreshMarginMs);

    return token;
  }

  function read() {
    return state.token !== null && performance.now() < state.endsAt
      ? Promise.resolve(state.token)
      : fly(FLIGHT_KEY, fetchFresh);
  }

  // Only the token that was refused: another caller may have fetched a fresh one meanwhile.
  function invalidate(token) {
    if (state.token === token) {
      state.token = null;
    }

    return true;
  }

  return Object.freeze({ read, invalidate });
}

function isUnauthorized(answer) {
  return answer?.status === HTTP_STATUS.UNAUTHORIZED;
}

export async function withAccessToken(cache, call, { isTokenRefused = isUnauthorized } = {}) {
  if (!isFunction(cache?.read) || !isFunction(cache?.invalidate) || !isFunction(call) || !isFunction(isTokenRefused)) {
    throw new TypeError('withAccessToken(cache, call, { isTokenRefused }) requires a cache of createAccessTokenCache(), a function of the token and isTokenRefused, a function of its answer');
  }

  const token = await cache.read();
  const answer = await call(token);

  if (!isTokenRefused(answer)) {
    return answer;
  }

  cache.invalidate(token);

  return call(await cache.read());
}
