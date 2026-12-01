import { createQuery } from '#core/db/query.js';
import { classifyChainError, listChannelProviders, sendThroughProviders } from '#core/notification/providers/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { TABLE } from '#enums/table.js';
import { isPositiveInteger, toNumber } from '#utils/type.js';

// The key of notify({ to }) that names a chat of its own, such as the one a change of the chat leaves.
const CONTACT_FIELD = 'telegramChatId';

const MUTED_FIELD = 'isTelegramMuted';

// The chat in the condition keeps the refusal of a chat replaced since from marking the one linked now; updated_at as
// the drain read the user lets anything written since win, such as a block and an unblock the webhook took meanwhile.
const MARK_REFUSED_SQL = `
  UPDATE users
  SET telegram_undeliverable_at = CURRENT_TIMESTAMP(3)
  WHERE id = :userId AND telegram_chat_id = :recipient AND telegram_undeliverable_at IS NULL AND updated_at = :updatedAt
`;

// notify() names a chat by the number of the row of the user, the drain by the text the row of the outbox keeps. Only
// that text is taken: Number() rounds a long fraction to a neighbouring chat.
function toChatId(value) {
  const chatId = toNumber(value);

  return isPositiveInteger(chatId) && String(chatId) === String(value)
    ? String(chatId)
    : null;
}

async function markRefused({ userId, user, recipient }) {
  const binding = { userId, recipient, updatedAt: user.updatedAt };
  const query = await createQuery(MARK_REFUSED_SQL, binding).cache({ tables: [TABLE.USERS] }).execute();

  return query.affectedRows() > 0;
}

// No markDelivered: a marked chat gets nothing to deliver, and the mark goes when the user unblocks the bot or links a
// chat again. No isAddressNamed either: the notice of a blocked chat names no chat, which never leaves the server.
export const telegramChannel = Object.freeze({
  name: NOTIFICATION_CHANNEL.TELEGRAM,
  isImmediate: false,
  contact: CONTACT_FIELD,
  mutedField: MUTED_FIELD,
  isEnabled(config) {
    return listChannelProviders(config, NOTIFICATION_CHANNEL.TELEGRAM).length > 0;
  },
  // A chat of the row's own, whatever the user has linked since; otherwise the linked chat while the bot is not blocked
  // there: a blocked bot is refused every message, so nothing goes until the user unblocks it or links a chat again.
  readRecipient(user, address = null) {
    if (address !== null) {
      return toChatId(address);
    }

    return isPositiveInteger(user?.telegramChatId) && !user.telegramUndeliverableAt
      ? String(user.telegramChatId)
      : null;
  },
  send(message, recipient, { row }) {
    return sendThroughProviders(NOTIFICATION_CHANNEL.TELEGRAM, message, recipient, { row });
  },
  classify: classifyChainError,
  markRefused,
  undeliverableType: NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE,
});
