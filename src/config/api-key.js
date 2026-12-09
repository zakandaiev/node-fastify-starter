export function createApiKeyConfig() {
  return Object.freeze({
    prefix: 'nfs_',

    maxPerUser: 10,

    touchInterval: '1h',

    // A request is let in by what a process keeps for config.auth.registryMemoryTtl alone.
    memoryTtl: '1h',
    memoryMaxEntries: 10_000,
  });
}
