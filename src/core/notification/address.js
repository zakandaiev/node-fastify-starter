import { isObject } from '#utils/type.js';

// completeRow() of core/outbox erases it at the final status, which a row written sent never passes through.
export const SECRET_FIELD = 'secret';

const RECIPIENT_FIELD = 'recipient';

export function withRowAddress(payload, address) {
  const secret = payload[SECRET_FIELD] ?? {};

  if (!isObject(secret)) {
    throw new TypeError('withRowAddress(payload, address) requires payload.secret to be a plain object or absent, as the address joins it');
  }

  return { ...payload, [SECRET_FIELD]: { ...secret, [RECIPIENT_FIELD]: address } };
}

export function readRowAddress(payload) {
  return payload?.[SECRET_FIELD]?.[RECIPIENT_FIELD] ?? null;
}
