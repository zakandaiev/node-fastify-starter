export function createIdempotencyConfig() {
  return Object.freeze({
    // Every kept answer stays this long in the main Redis, which evicts nothing.
    ttl: '1h',

    // Above two transactions of db.transactionTimeout: one with retry runs its second attempt under a deadline of its own.
    // The keys of a process that dies stay held this long.
    lease: '2m',

    retryAfter: '1s',

    keyMaxLength: 255,

    // A larger answer is not kept, and its retry runs again.
    answerMaxBytes: 16 * 1024,

    memoryMaxEntries: 1000,
  });
}
