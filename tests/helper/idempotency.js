import { sha256 } from '#utils/hash.js';

const NAMESPACE = 'idempotency:';
const KEY_DIGEST = 'base64url';

// The whole key of a record, with the prefix of the client that wrote it, for a client of the tests that has none.
export function toIdempotencyRecordKey(keyPrefix, userId, key) {
  return `${keyPrefix}${NAMESPACE}${userId}:${sha256(key, KEY_DIGEST)}`;
}
