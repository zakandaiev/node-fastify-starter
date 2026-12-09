export function createRateLimitConfig() {
  return Object.freeze({
    tiers: Object.freeze({
      guest: Object.freeze({ max: 100, window: '1m' }),
      user: Object.freeze({ max: 300, window: '1m' }),
    }),

    ban: 30,

    // Limits that routes name in security.rateLimit.
    routes: Object.freeze({
      auth: Object.freeze({ max: 10, window: '1m' }),

      publicRead: Object.freeze({ max: 600, window: '1m', ban: null }),

      report: Object.freeze({ max: 20, maxWithKey: 100, window: '1m' }),

      // The database holds the cooldown, the caps and the attempts (config.verification), these only a flood: a user who
      // waits as the answers tell must never meet them.
      contactCode: Object.freeze({ max: 3, window: '1m' }),
      contactCheck: Object.freeze({ max: 5, window: '1m' }),

      stream: Object.freeze({ max: 30, window: '1m' }),
    }),

    memoryMaxEntries: 10_000,

    reportWindow: '1m',
    reportMaxEntries: 1000,
  });
}
