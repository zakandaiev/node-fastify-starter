import { isObject } from '#utils/type.js';

// The field only a send reads. completeRow() of core/outbox erases it at the final status, which a row written sent
// never passes through.
export const SECRET_FIELD = 'secret';

// An address of a row's own rides in its secret: a row of the inbox never keeps it, and one that is sent loses it at its
// final status, so a mistyped address of a stranger is not kept for the months the row stays.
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
