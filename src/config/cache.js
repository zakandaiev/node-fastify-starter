export function createCacheConfig() {
  return Object.freeze({
    // Also how long an entry cached before a version bump that failed can be served, unless its query set its own ttl.
    defaultTtl: '5m',

    outageAlertAfter: '1m',
  });
}
