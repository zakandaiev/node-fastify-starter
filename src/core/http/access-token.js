import { HTTP_STATUS } from '#enums/http-status.js';
import { singleFlight } from '#utils/async.js';
import { isFunction, isNonEmptyString, isNumber } from '#utils/type.js';

const FLIGHT_KEY = 'token';

// A token that lives less than twice the margin is fetched again at half of its life, not at once.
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

// One token for each process and provider, fetched once for every caller that waits for it. Its life runs on the clock
// of the process from the start of the fetch that got it, so a slow answer never stretches it; a fetch that fails leaves
// nothing behind, and the next read asks again.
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

// call(token) resolves with an answer, one of fetchUpstream() for the default isTokenRefused(). An answer isTokenRefused()
// takes for a refusal of the token, by default a 401, gets one more call with a fresh token, since the provider may drop
// a token before its end; a second refusal is the answer the caller judges: the credentials themselves fail.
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
