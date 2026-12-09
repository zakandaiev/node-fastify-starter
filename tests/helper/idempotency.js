import { sha256 } from '#utils/hash.js';

const NAMESPACE = 'idempotency:';
const KEY_DIGEST = 'base64url';

export function toIdempotencyRecordKey(keyPrefix, userId, key) {
  return `${keyPrefix}${NAMESPACE}${userId}:${sha256(key, KEY_DIGEST)}`;
}
