export function createApiKeyConfig() {
  return Object.freeze({
    // Opens every key, so a secret scanner can find one that leaks: lower-case letters and digits, ending in "_".
    prefix: 'nfs_',

    // The keys a user may hold at once.
    maxPerUser: 10,

    // last_used_at of a key is written at most once in this long: the time of the last use is told to it.
    touchInterval: '1h',

    // How long and how many keys a process keeps once it has checked them, for the limiter to count a request by its key,
    // and once it has revoked them, to refuse them. A request is let in by what the process keeps for
    // config.auth.registryMemoryTtl alone.
    memoryTtl: '1h',
    memoryMaxEntries: 10_000,
  });
}
