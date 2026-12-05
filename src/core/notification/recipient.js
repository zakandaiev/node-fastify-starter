import { ACCOUNT_FIELDS } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { createQuery } from '#core/db/query.js';
import { isSendableRecipient, NOTIFICATION_CHANNELS } from '#core/notification/channels/index.js';
import { camelToSnakeKey } from '#utils/case.js';
import { assertUuid } from '#utils/id.js';
import { isFunction, isNonEmptyString } from '#utils/type.js';

// The moment of the last write to the row: the mark the drain writes after a refused send loses to anything written to
// the user since this read (markRefused() of core/notification/channels/telegram.js).
const CHANGED_AT_FIELD = 'updatedAt';

// ACCOUNT_FIELDS, which notify() reads under the lock of the user, and the moment of the last write: a contact or a
// mutedField of a channel outside ACCOUNT_FIELDS is never read.
const USER_SQL = `SELECT ${[...ACCOUNT_FIELDS, CHANGED_AT_FIELD].map((field) => camelToSnakeKey(field)).join(', ')} FROM users WHERE id = :id`;

// Never locked and never cached: the drain reads the user at each send, while a flow on the user may hold the row, and a
// change written since must stop the next send.
export async function findNotifiedUser(userId) {
  assertUuid(userId, 'findNotifiedUser(userId)', 'a user');

  const query = await createQuery(USER_SQL, { id: userId }).execute();

  return query.fetch();
}

export function isMutableChannel(channel) {
  return isNonEmptyString(channel?.mutedField);
}

export const MUTED_FIELDS = Object.freeze(Object.values(NOTIFICATION_CHANNELS)
  .filter((channel) => isMutableChannel(channel))
  .map((channel) => channel.mutedField));

export function isChannelMuted(channel, user) {
  return isMutableChannel(channel) && user?.[channel.mutedField] === true;
}

export function isMutedFor(template, channel, user) {
  return template?.isMutable === true && isChannelMuted(channel, user);
}

// A promise for every channel, though only a channel with findRecipient() reads the database for it: a caller that
// compared a recipient it did not wait for with null would take every channel for reachable.
export async function findSendableRecipient(channel, user, { address = null, config = getContext().config } = {}) {
  const recipient = isFunction(channel.findRecipient)
    ? await channel.findRecipient(user, { config })
    : channel.readRecipient(user, address);

  return recipient !== null && isSendableRecipient(channel, recipient, config)
    ? recipient
    : null;
}
