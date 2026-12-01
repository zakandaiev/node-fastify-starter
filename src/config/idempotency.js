export function createIdempotencyConfig() {
  return Object.freeze({
    // How long a retry gets the first answer of its key. A retry after a lost answer comes within minutes, and every kept
    // answer stays this long in the main Redis, which evicts nothing.
    ttl: '1h',

    // How long a run holds its key: above two transactions of db.transactionTimeout, since one with retry runs its second
    // attempt under a deadline of its own. The keys of a process that dies stay held this long.
    lease: '2m',

    retryAfter: '1s',

    keyMaxLength: 255,

    // A larger answer is not kept, and its retry runs again.
    answerMaxBytes: 16 * 1024,

    // Every key and answer of a process is kept in its memory too, read before Redis, so it holds while Redis is away:
    // at most this many, and as many outcomes waiting for Redis.
    memoryMaxEntries: 1000,
  });
}
