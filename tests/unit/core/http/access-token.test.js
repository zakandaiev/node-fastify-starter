import { createAccessTokenCache, withAccessToken } from '#core/http/access-token.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const MARGIN_MS = convertStringToMs('5m');
const LIFE_MS = convertStringToMs('1h');
const SHORT_LIFE_MS = convertStringToMs('4m');
const FETCH_MS = convertStringToMs('30s');
const CLOCK_START_MS = 1000;

const CACHE_SIGNATURE_MESSAGE = 'createAccessTokenCache(fetchToken, { refreshMarginMs }) requires a function that fetches a token and the margin in milliseconds, not below zero';
const ISSUED_MESSAGE = 'fetchToken() of createAccessTokenCache() must resolve with { token, expiresInMs }: a non-empty token and its life in milliseconds above zero';
const WITH_SIGNATURE_MESSAGE = 'withAccessToken(cache, call, { isTokenRefused }) requires a cache of createAccessTokenCache(), a function of the token and isTokenRefused, a function of its answer';

const UNAUTHORIZED_STATUS = 401;

// The clock the life of a token goes by.
function mockClock(t) {
  const clock = { now: CLOCK_START_MS };

  t.mock.method(performance, 'now', () => clock.now);

  return clock;
}

// Issues token-1, token-2, and so on, each living lifeMs. A fetch waits for the gate when there is one, and moves the
// clock by fetchMs when there is one: an answer that comes that long after its request.
function createIssuer({
  clock = null,
  lifeMs = LIFE_MS,
  fetchMs = 0,
  gate = null,
} = {}) {
  const issued = [];

  async function fetchToken() {
    const token = `token-${issued.length + 1}`;

    issued.push(token);
    await gate;

    if (clock !== null) {
      clock.now += fetchMs;
    }

    return { token, expiresInMs: lifeMs };
  }

  return { issued, fetchToken };
}

function createCache(issuer, refreshMarginMs = MARGIN_MS) {
  return createAccessTokenCache(issuer.fetchToken, { refreshMarginMs });
}

// Answers each token with what answerToken() gives for it, and keeps the tokens it was called with.
function createCall(answerToken) {
  const tokens = [];

  function call(token) {
    tokens.push(token);

    return answerToken(token, tokens.length);
  }

  return { tokens, call };
}

describe('createAccessTokenCache(): one token for every caller', () => {
  test('fetches once for all the callers that wait at the same time, and gives the token it keeps to the reads after them', async () => {
    const gate = Promise.withResolvers();
    const issuer = createIssuer({ gate: gate.promise });
    const cache = createCache(issuer);
    const reads = Promise.all([cache.read(), cache.read(), cache.read()]);

    assert.deepEqual(issuer.issued, ['token-1']);
    gate.resolve();
    assert.deepEqual(await reads, ['token-1', 'token-1', 'token-1']);
    assert.equal(await cache.read(), 'token-1');
    assert.deepEqual(issuer.issued, ['token-1']);
  });

  test('gives the failure of a fetch to every caller that waited for it and keeps nothing of it: the next read asks again', async () => {
    const gate = Promise.withResolvers();
    const failure = new Error('The token endpoint is down');
    const issued = [];

    async function fetchToken() {
      issued.push(issued.length + 1);
      await gate.promise;

      if (issued.length === 1) {
        throw failure;
      }

      return { token: `token-${issued.length}`, expiresInMs: LIFE_MS };
    }

    const cache = createAccessTokenCache(fetchToken, { refreshMarginMs: MARGIN_MS });
    const reads = [cache.read(), cache.read()];

    gate.resolve();
    assert.deepEqual(await Promise.all(reads.map((read) => rejectionOf(read))), [failure, failure]);
    assert.equal(await cache.read(), 'token-2');
    assert.deepEqual(issued, [1, 2]);
  });

  test('takes a fetch that throws before it awaits anything for a failed one', async () => {
    const failure = new TypeError('settings without a token address');
    const cache = createAccessTokenCache(() => {
      throw failure;
    }, { refreshMarginMs: MARGIN_MS });

    assert.equal(await rejectionOf(cache.read()), failure);
    assert.equal(await rejectionOf(cache.read()), failure);
  });

  test('fails a fetch that resolves without a non-empty token and a life in milliseconds above zero, and keeps nothing of it', async () => {
    const answers = [
      null,
      {},
      'token',
      { token: '', expiresInMs: LIFE_MS },
      { token: 42, expiresInMs: LIFE_MS },
      { token: 'token', expiresInMs: 0 },
      { token: 'token', expiresInMs: -LIFE_MS },
      { token: 'token', expiresInMs: Number.NaN },
      { token: 'token', expiresInMs: Infinity },
      { token: 'token', expiresInMs: String(LIFE_MS) },
      { token: 'token' },
    ];

    await Promise.all(answers.map(async (answer) => {
      const fetched = [answer, { token: 'token-2', expiresInMs: LIFE_MS }];
      const cache = createAccessTokenCache(async () => fetched.shift(), { refreshMarginMs: MARGIN_MS });

      await assert.rejects(cache.read(), { name: 'TypeError', message: ISSUED_MESSAGE }, JSON.stringify(answer));
      assert.equal(await cache.read(), 'token-2', JSON.stringify(answer));
    }));
  });
});

describe('createAccessTokenCache(): the life of a token', () => {
  test('keeps a token for its life less the margin, counted from the start of the fetch that got it: a slow answer never stretches it', async (t) => {
    const clock = mockClock(t);
    const issuer = createIssuer({ clock, fetchMs: FETCH_MS });
    const cache = createCache(issuer);
    const endsAt = CLOCK_START_MS + LIFE_MS - MARGIN_MS;

    assert.equal(await cache.read(), 'token-1');
    assert.equal(clock.now, CLOCK_START_MS + FETCH_MS);
    clock.now = endsAt - 1;
    assert.equal(await cache.read(), 'token-1');
    clock.now = endsAt;
    assert.equal(await cache.read(), 'token-2');
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('keeps a token that lives less than twice the margin for half of its life, never for none of it', async (t) => {
    const clock = mockClock(t);
    const issuer = createIssuer({ clock, lifeMs: SHORT_LIFE_MS });
    const cache = createCache(issuer);
    const endsAt = CLOCK_START_MS + SHORT_LIFE_MS / 2;

    assert.equal(await cache.read(), 'token-1');
    assert.equal(await cache.read(), 'token-1');
    clock.now = endsAt - 1;
    assert.equal(await cache.read(), 'token-1');
    clock.now = endsAt;
    assert.equal(await cache.read(), 'token-2');
  });

  test('keeps a token for its whole life with a margin of zero', async (t) => {
    const clock = mockClock(t);
    const issuer = createIssuer({ clock });
    const cache = createCache(issuer, 0);

    assert.equal(await cache.read(), 'token-1');
    clock.now = CLOCK_START_MS + LIFE_MS - 1;
    assert.equal(await cache.read(), 'token-1');
    clock.now = CLOCK_START_MS + LIFE_MS;
    assert.equal(await cache.read(), 'token-2');
  });
});

describe('createAccessTokenCache(): invalidate()', () => {
  test('drops the token while it is still the one kept: a caller refused with an older token leaves the fresh one alone', async () => {
    const issuer = createIssuer();
    const cache = createCache(issuer);

    assert.equal(await cache.read(), 'token-1');
    assert.equal(cache.invalidate('token-1'), true);
    assert.equal(await cache.read(), 'token-2');
    assert.equal(cache.invalidate('token-1'), true);
    assert.equal(await cache.read(), 'token-2');
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('changes nothing for a token it never kept, before the first read and after it', async () => {
    const issuer = createIssuer();
    const cache = createCache(issuer);

    ['token-0', '', null, undefined].forEach((token) => cache.invalidate(token));
    assert.equal(await cache.read(), 'token-1');
    ['token-0', '', null, undefined].forEach((token) => cache.invalidate(token));
    assert.equal(await cache.read(), 'token-1');
    assert.deepEqual(issuer.issued, ['token-1']);
  });
});

describe('createAccessTokenCache(): arguments', () => {
  test('gives a frozen record of read() and invalidate()', () => {
    const cache = createCache(createIssuer());

    assert.deepEqual(Object.keys(cache), ['read', 'invalidate']);
    assert.equal(Object.isFrozen(cache), true);
  });

  test('requires a function that fetches a token and the margin in milliseconds, not below zero', () => {
    const { fetchToken } = createIssuer();
    const calls = [
      [],
      [null],
      ['https://idp.example.com/token'],
      [{ fetchToken }, { refreshMarginMs: MARGIN_MS }],
      [fetchToken],
      [fetchToken, {}],
      [fetchToken, { refreshMarginMs: -1 }],
      [fetchToken, { refreshMarginMs: Number.NaN }],
      [fetchToken, { refreshMarginMs: Infinity }],
      [fetchToken, { refreshMarginMs: '5m' }],
    ];

    calls.forEach((args) => {
      assert.throws(() => createAccessTokenCache(...args), { name: 'TypeError', message: CACHE_SIGNATURE_MESSAGE }, String(args.length));
    });
  });
});

describe('withAccessToken()', () => {
  test('calls with the token the cache keeps and gives back an answer of any status but 401 as it is, with no second call', async () => {
    const answers = [{ status: 200 }, { status: 201 }, { status: 400 }, { status: 403 }, { status: 429 }, { status: 503 }, null];

    await Promise.all(answers.map(async (answer) => {
      const issuer = createIssuer();
      const { tokens, call } = createCall(() => answer);

      assert.equal(await withAccessToken(createCache(issuer), call), answer, JSON.stringify(answer));
      assert.deepEqual(tokens, ['token-1'], JSON.stringify(answer));
      assert.deepEqual(issuer.issued, ['token-1'], JSON.stringify(answer));
    }));
  });

  test('drops the token a 401 refused and calls once more with a fresh one: a provider may drop a token before its end', async () => {
    const issuer = createIssuer();
    const cache = createCache(issuer);
    const accepted = { status: 200 };
    const { tokens, call } = createCall((token, count) => (count === 1 ? { status: UNAUTHORIZED_STATUS } : accepted));

    assert.equal(await withAccessToken(cache, call), accepted);
    assert.deepEqual(tokens, ['token-1', 'token-2']);
    assert.equal(await cache.read(), 'token-2');
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('gives back a second 401 as the answer, with no third call: the credentials themselves fail, and the caller judges that', async () => {
    const issuer = createIssuer();
    const { tokens, call } = createCall(() => ({ status: UNAUTHORIZED_STATUS }));

    assert.deepEqual(await withAccessToken(createCache(issuer), call), { status: UNAUTHORIZED_STATUS });
    assert.deepEqual(tokens, ['token-1', 'token-2']);
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('leaves the fresh token another caller fetched after a 401 to the same old token: two refused callers fetch one fresh token', async () => {
    const issuer = createIssuer();
    const cache = createCache(issuer);
    const { tokens, call } = createCall((token) => ({ status: token === 'token-1' ? UNAUTHORIZED_STATUS : 200 }));
    const answers = await Promise.all([withAccessToken(cache, call), withAccessToken(cache, call)]);

    assert.deepEqual(answers, [{ status: 200 }, { status: 200 }]);
    assert.deepEqual(tokens, ['token-1', 'token-1', 'token-2', 'token-2']);
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('rejects with the failure of the fetch of the fresh token after a 401', async () => {
    const failure = new Error('The token endpoint is down');
    const issued = [];

    async function fetchToken() {
      issued.push(issued.length + 1);

      if (issued.length > 1) {
        throw failure;
      }

      return { token: 'token-1', expiresInMs: LIFE_MS };
    }

    const { tokens, call } = createCall(() => ({ status: UNAUTHORIZED_STATUS }));
    const cache = createAccessTokenCache(fetchToken, { refreshMarginMs: MARGIN_MS });

    assert.equal(await rejectionOf(withAccessToken(cache, call)), failure);
    assert.deepEqual(tokens, ['token-1']);
  });

  test('takes the answers isTokenRefused() names for refusals of the token instead of a 401: a 401 it does not name is the answer, with no fresh token', async () => {
    const issuer = createIssuer();
    const cache = createCache(issuer);
    const thirdParty = { status: UNAUTHORIZED_STATUS, isThirdParty: true };
    const { tokens, call } = createCall(() => thirdParty);

    function isTokenRefused(answer) {
      return answer.status === UNAUTHORIZED_STATUS && !answer.isThirdParty;
    }

    assert.equal(await withAccessToken(cache, call, { isTokenRefused }), thirdParty);
    assert.deepEqual(tokens, ['token-1']);
    assert.equal(await cache.read(), 'token-1');
    assert.deepEqual(issuer.issued, ['token-1']);
  });

  test('gets a fresh token for an answer isTokenRefused() names, whatever its status, and gives back the second answer as it is', async () => {
    const issuer = createIssuer();
    const refused = { status: 403, isTokenExpired: true };
    const answers = [refused, refused];
    const { tokens, call } = createCall((token, count) => answers[count - 1]);

    assert.equal(await withAccessToken(createCache(issuer), call, { isTokenRefused: (answer) => answer.isTokenExpired }), refused);
    assert.deepEqual(tokens, ['token-1', 'token-2']);
    assert.deepEqual(issuer.issued, ['token-1', 'token-2']);
  });

  test('takes a 401 for a refusal of the token while isTokenRefused is left out or undefined', async () => {
    await Promise.all([{}, { isTokenRefused: undefined }].map(async (options, index) => {
      const issuer = createIssuer();
      const { tokens, call } = createCall((token, count) => ({ status: count === 1 ? UNAUTHORIZED_STATUS : 200 }));

      assert.deepEqual(await withAccessToken(createCache(issuer), call, options), { status: 200 }, String(index));
      assert.deepEqual(tokens, ['token-1', 'token-2'], String(index));
    }));
  });

  test('requires a cache of createAccessTokenCache(), a function of the token and isTokenRefused, a function of its answer', async () => {
    const cache = createCache(createIssuer());
    const { call } = createCall(() => ({ status: 200 }));
    const calls = [
      [null, call],
      [undefined, call],
      [{}, call],
      [{ read: cache.read }, call],
      [{ invalidate: cache.invalidate }, call],
      [cache, null],
      [cache, 'call'],
      [cache, call, { isTokenRefused: null }],
      [cache, call, { isTokenRefused: 401 }],
    ];

    await Promise.all(calls.map(([wrongCache, wrongCall, options], index) => assert.rejects(
      withAccessToken(wrongCache, wrongCall, options),
      { name: 'TypeError', message: WITH_SIGNATURE_MESSAGE },
      String(index),
    )));
  });
});
