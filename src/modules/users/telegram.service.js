import { writeAudit } from '#core/audit/index.js';
import { ACCOUNT_CHANNELS } from '#core/auth/account.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount, lockUsers } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { notify } from '#core/notification/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { readProviderSettings } from '#core/notification/providers/index.js';
import { renderNotification } from '#core/notification/render.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { readWebhookUrl } from '#core/notification/providers/webhook.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { callBotApi, deriveWebhookSecret, isBotApiSuccess } from '#core/telegram/bot-api.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import { findTelegramChatOwner, findTelegramLink, updateUserFields } from '#modules/users/users.repository.js';
import { removeContactOf } from '#modules/users/users.service.js';
import {
  addToDate,
  convertStringToWholeSeconds,
  fromUnixSeconds,
  isFuture,
  nowUtc,
  toUtcIso,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { assertUuid } from '#utils/id.js';
import { randomToken } from '#utils/random.js';
import {
  isNonNegativeInteger,
  isObject,
  isPositiveInteger,
  isString,
} from '#utils/type.js';

const DEEP_LINK_URL = 'https://t.me';
const START_PARAMETER = 'start';

// What the bot gets when a deep link is opened: the command and the parameter of the link, which Telegram takes as 1 to
// 64 of these characters. The command alone is the bot started without a link.
const START_REGEXP = /^\/start(?: ([A-Za-z0-9_-]{1,64}))?$/;

const STOP_REGEXP = /^\/stop$/;

const PRIVATE_CHAT = 'private';

const MEMBER_STATUS = Object.freeze({ KICKED: 'kicked', MEMBER: 'member' });

const SET_WEBHOOK_METHOD = 'setWebhook';
const WEBHOOK_SERVICE = 'telegram-webhook';

// The kinds of update the webhook reads: Telegram is asked for these alone.
const UPDATE_KINDS = Object.freeze(['message', 'my_chat_member']);

const LINKED_KEY_PREFIX = 'telegram-linked:';
const UNLINKED_KEY_PREFIX = 'telegram-unlinked:';
const UNDELIVERABLE_KEY_PREFIX = 'telegram-undeliverable:';

const UNDELIVERABLE_CHANNELS = Object.freeze([NOTIFICATION_CHANNEL.WEB]);
const CHAT_CHANNELS = Object.freeze([NOTIFICATION_CHANNEL.TELEGRAM]);
const ACCOUNT_CHANNELS_WITHOUT_CHAT = Object.freeze(ACCOUNT_CHANNELS.filter((name) => name !== NOTIFICATION_CHANNEL.TELEGRAM));

const UNLINKED_FIELDS = Object.freeze({
  telegramChatId: null,
  telegramLinkedAt: null,
  telegramUndeliverableAt: null,
  telegramLinkHash: null,
  telegramLinkExpiresAt: null,
});

const REPLY = Object.freeze({
  OPEN_LINK: 'open-link',
  TAKEN: 'taken',
  LINKED: 'linked',
  UNLINKED: 'unlinked',
});

// The replies a template of the chat words already: what the chat hears once linked, or once unlinked.
const TEMPLATE_REPLIES = Object.freeze({
  [REPLY.LINKED]: NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
  [REPLY.UNLINKED]: NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
});

const REPLY_TEXTS = Object.freeze({
  [LOCALE.EN]: Object.freeze({
    [REPLY.OPEN_LINK]: Object.freeze({
      title: 'Open a new link',
      body: (app) => `To get the notices of your ${app} account in this chat, open a new link in its notification settings.`,
    }),
    [REPLY.TAKEN]: Object.freeze({
      title: 'Telegram linked to another account',
      body: (app) => `This Telegram is linked to another account of ${app}. Unlink it there, or send /stop here, then open a new link.`,
    }),
  }),
  [LOCALE.UK]: Object.freeze({
    [REPLY.OPEN_LINK]: Object.freeze({
      title: 'Відкрийте нове посилання',
      body: (app) => `Щоб отримувати сповіщення облікового запису ${app} у цьому чаті, відкрийте нове посилання в налаштуваннях сповіщень.`,
    }),
    [REPLY.TAKEN]: Object.freeze({
      title: 'Telegram прив’язано до іншого облікового запису',
      body: (app) => `Цей Telegram прив’язано до іншого облікового запису ${app}. Відв’яжіть його там або надішліть тут /stop, а тоді відкрийте нове посилання.`,
    }),
  }),
});

const REPLY_FAILED_MESSAGE = 'Telegram reply not sent';

function requireBotSettings(config, signature) {
  const settings = readProviderSettings(config, telegramProvider);

  if (settings === null) {
    throw new Error(`${signature} requires the bot of config.notification.telegram: APP_TELEGRAM_BOT_TOKEN and APP_TELEGRAM_BOT_USERNAME`);
  }

  return settings;
}

// The token rides in the link alone: the row keeps its hash, as a session keeps that of its refresh token. A new link
// ends the one before it.
export async function createTelegramLink(userId) {
  const signature = 'createTelegramLink(userId)';

  assertUuid(userId, signature, 'a user');

  const { config } = getContext();
  const { botUsername } = requireBotSettings(config, signature);
  const { linkTtl } = config.notification.telegram;
  const token = randomToken();

  await withTransaction(async () => {
    const user = await lockAccount(userId);

    return updateUserFields(user.id, { telegramLinkHash: sha256(token), telegramLinkExpiresAt: addToDate(nowUtc(), linkTtl) });
  }, SESSION_TRANSACTION);

  return { url: `${DEEP_LINK_URL}/${botUsername}?${START_PARAMETER}=${token}`, expiresIn: convertStringToWholeSeconds(linkTtl) };
}

function isPrivateChat(chat) {
  return chat?.type === PRIVATE_CHAT && isPositiveInteger(chat.id);
}

// The moment Telegram gives the event, not the one its update came at: an update it sends again comes later.
function readEventMoment(date) {
  return isPositiveInteger(date)
    ? fromUnixSeconds(date)
    : nowUtc();
}

function toUpdateKey(prefix, updateId) {
  return isNonNegativeInteger(updateId)
    ? `${prefix}${updateId}`
    : null;
}

function isLinkedChatReachable(user) {
  return telegramChannel.readRecipient(user) !== null;
}

function notifyUnlinked(user, { channels, unlinkedAt, updateId }) {
  return notify({
    to: channels.includes(NOTIFICATION_CHANNEL.TELEGRAM)
      ? { userId: user.id, telegramChatId: user.telegramChatId }
      : { userId: user.id },
    type: NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
    payload: { unlinkedAt: toUtcIso(unlinkedAt) },
    channels,
    dedupKey: toUpdateKey(UNLINKED_KEY_PREFIX, updateId),
  });
}

async function unlinkChat(user, {
  actorId,
  request,
  updateId,
  isChatReachable,
}) {
  const isHeld = await removeContactOf(user, {
    contactType: NOTIFICATION_CHANNEL.TELEGRAM,
    fields: UNLINKED_FIELDS,
    isHeld: (held) => held.telegramChatId !== null,
    actorId,
    request,
  });

  if (!isHeld) {
    return false;
  }

  await notifyUnlinked(user, {
    channels: isChatReachable
      ? ACCOUNT_CHANNELS
      : ACCOUNT_CHANNELS_WITHOUT_CHAT,
    unlinkedAt: nowUtc(),
    updateId,
  });

  return true;
}

// Whatever the state of the bot: a chat stays removable once the app no longer has one. A link not yet used goes too,
// and only the unlink of a chat is recorded and told.
export async function removeTelegram({ userId, request } = {}) {
  assertUuid(userId, 'removeTelegram({ userId, request })', 'a user');

  return withTransaction(async () => {
    const user = await lockAccount(userId);

    return unlinkChat(user, { actorId: user.id, request, isChatReachable: isLinkedChatReachable(user) });
  }, SESSION_TRANSACTION);
}

// Found by the hash without a lock and locked by its key, as every flow locks a user: under the lock the hash is read
// again, since a new link or the use of this one may have come between.
async function lockLinkOwner(linkHash) {
  const found = await findTelegramLink(linkHash);

  if (found === null) {
    return null;
  }

  const [user = null] = await lockUsers([found.id]);
  const link = await findTelegramLink(linkHash);

  return user !== null && link?.id === user.id
    ? { user, expiresAt: link.telegramLinkExpiresAt }
    : null;
}

// Every use of a live link moves the moment of the link, the same chat too: a page that polls GET /me sees the link
// used. Telegram, not the user, sends the update: the record names no address.
async function writeLink(user, { chatId, updateId }) {
  const isChanged = user.telegramChatId !== chatId;
  const now = nowUtc();

  await updateUserFields(user.id, {
    telegramChatId: chatId,
    telegramLinkedAt: now,
    telegramUndeliverableAt: null,
    telegramLinkHash: null,
    telegramLinkExpiresAt: null,
  });
  await writeAudit({
    action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
    entityType: TABLE.USERS,
    entityId: user.id,
    actorId: user.id,
    meta: { contactType: NOTIFICATION_CHANNEL.TELEGRAM, isChanged },
  });

  if (!isChanged) {
    return false;
  }

  await notify({
    to: { userId: user.id },
    type: NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
    payload: { linkedAt: toUtcIso(now) },
    channels: ACCOUNT_CHANNELS,
    dedupKey: toUpdateKey(LINKED_KEY_PREFIX, updateId),
  });

  if (isLinkedChatReachable(user)) {
    await notifyUnlinked(user, { channels: CHAT_CHANNELS, unlinkedAt: now, updateId });
  }

  return true;
}

// The reply the chat is owed, or null for a chat linked now, which the notice of the link tells. The link is judged at
// the moment the user pressed Start; a chat of another account stays where it is.
function linkChat({
  token,
  chatId,
  pressedAt,
  updateId,
}) {
  return withTransaction(async () => {
    const owner = await lockLinkOwner(sha256(token));

    if (owner === null || !isFuture(owner.expiresAt, pressedAt) || owner.user.status !== USER_STATUS.ACTIVE) {
      return REPLY.OPEN_LINK;
    }

    const holderId = await findTelegramChatOwner(chatId);

    if (holderId !== null && holderId !== owner.user.id) {
      return REPLY.TAKEN;
    }

    return await writeLink(owner.user, { chatId, updateId })
      ? null
      : REPLY.LINKED;
  }, SESSION_TRANSACTION);
}

// Found by the chat without a lock and locked by its key: a chat linked to another user meanwhile is no longer this one's.
async function lockChatOwner(chatId) {
  const ownerId = await findTelegramChatOwner(chatId);

  if (ownerId === null) {
    return null;
  }

  const [user = null] = await lockUsers([ownerId]);

  return user?.telegramChatId === chatId
    ? user
    : null;
}

// Once for a block: the drain that meets the refusal of a message first marks the chat and tells the inbox the same way.
function markBlocked(chatId, { blockedAt, updateId }) {
  return withTransaction(async () => {
    const user = await lockChatOwner(chatId);

    if (user === null || user.telegramUndeliverableAt !== null) {
      return false;
    }

    await updateUserFields(user.id, { telegramUndeliverableAt: blockedAt });
    await notify({
      to: { userId: user.id },
      type: NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE,
      payload: {},
      channels: UNDELIVERABLE_CHANNELS,
      dedupKey: toUpdateKey(UNDELIVERABLE_KEY_PREFIX, updateId),
    });

    return true;
  }, SESSION_TRANSACTION);
}

function markUnblocked(chatId) {
  return withTransaction(async () => {
    const user = await lockChatOwner(chatId);

    if (user === null || user.telegramUndeliverableAt === null) {
      return false;
    }

    await updateUserFields(user.id, { telegramUndeliverableAt: null });

    return true;
  }, SESSION_TRANSACTION);
}

// A chat linked already hears so, whatever brought the command: Restart after the bot is unblocked sends a bare /start,
// and a link opened twice comes twice. A command proves the bot unblocked, so a mark the webhook never cleared goes.
async function readReply(reply, chatId) {
  if (reply !== REPLY.OPEN_LINK) {
    return reply;
  }

  if (await findTelegramChatOwner(chatId) === null) {
    return REPLY.OPEN_LINK;
  }

  await markUnblocked(chatId);

  return REPLY.LINKED;
}

function composeReply(reply, languageCode) {
  const { config } = getContext();

  if (Object.hasOwn(TEMPLATE_REPLIES, reply)) {
    return renderNotification({ type: TEMPLATE_REPLIES[reply], channel: NOTIFICATION_CHANNEL.TELEGRAM, locale: languageCode });
  }

  const texts = REPLY_TEXTS[resolveLocale(languageCode)][reply];

  return composeTelegram(texts.title, [texts.body(config.app.nameFormatted)], { url: config.notification.links.telegram });
}

// After the commit, and the best it can: a reply that does not reach the chat is no failure of the update, which
// Telegram would send again.
async function sendReply(chatId, reply, languageCode) {
  const { config, log } = getContext();
  const message = composeReply(reply, languageCode);

  try {
    await telegramProvider.send(message, String(chatId), { settings: readProviderSettings(config, telegramProvider), config });

    return true;
  } catch (err) {
    log.warn({ err, telegram: { reply } }, REPLY_FAILED_MESSAGE);

    return false;
  }
}

async function takeStart(message, token, updateId) {
  const chatId = message.chat.id;
  const reply = token === undefined
    ? REPLY.OPEN_LINK
    : await linkChat({
      token,
      chatId,
      pressedAt: readEventMoment(message.date),
      updateId,
    });

  if (reply === null) {
    return true;
  }

  return sendReply(chatId, await readReply(reply, chatId), message.from?.language_code);
}

// /stop frees the chat from the account that holds it, though a stranger's link linked it; the actor is no user of the
// app. The outbox tells the chat, as it tells the inbox, but sends nothing for a blocked account: its chat hears it at
// once.
function releaseChat(chatId, updateId) {
  return withTransaction(async () => {
    const holder = await lockChatOwner(chatId);

    if (holder === null) {
      return REPLY.OPEN_LINK;
    }

    const isActive = holder.status === USER_STATUS.ACTIVE;

    await unlinkChat(holder, { actorId: null, updateId, isChatReachable: isActive });

    return isActive
      ? null
      : REPLY.UNLINKED;
  }, SESSION_TRANSACTION);
}

async function takeStop(message, updateId) {
  const reply = await releaseChat(message.chat.id, updateId);

  if (reply === null) {
    return true;
  }

  return sendReply(message.chat.id, reply, message.from?.language_code);
}

async function takeMessage(message, updateId) {
  if (!isString(message.text)) {
    return false;
  }

  if (STOP_REGEXP.test(message.text)) {
    return takeStop(message, updateId);
  }

  const start = START_REGEXP.exec(message.text);

  if (start === null) {
    return false;
  }

  const [, token] = start;

  return takeStart(message, token, updateId);
}

async function takeMemberChange(change, updateId) {
  const status = change.new_chat_member?.status;

  if (status === MEMBER_STATUS.KICKED) {
    return markBlocked(change.chat.id, { blockedAt: readEventMoment(change.date), updateId });
  }

  return status === MEMBER_STATUS.MEMBER
    ? markUnblocked(change.chat.id)
    : false;
}

// An update of another kind, or of a chat that is not private, is done with: only a failure of the database leaves one
// for Telegram to send again.
export async function takeTelegramUpdate(update) {
  if (!isObject(update)) {
    throw new TypeError('takeTelegramUpdate(update) requires an update of the Bot API, a plain object');
  }

  if (isPrivateChat(update.message?.chat)) {
    return takeMessage(update.message, update.update_id);
  }

  return isPrivateChat(update.my_chat_member?.chat)
    ? takeMemberChange(update.my_chat_member, update.update_id)
    : false;
}

// The address of the route, the secret it checks and the kinds of update it reads, all made of the config: once more
// whenever the address of the app or the token of the bot changes.
export async function setTelegramWebhook() {
  const { config } = getContext();
  const { apiUrl, botToken } = requireBotSettings(config, 'setTelegramWebhook()');
  const url = readWebhookUrl(config, NOTIFICATION_PROVIDER.TELEGRAM);
  const { status, answer } = await callBotApi(SET_WEBHOOK_METHOD, {
    apiUrl,
    botToken,
    body: { url, secret_token: deriveWebhookSecret(botToken), allowed_updates: UPDATE_KINDS },
    service: WEBHOOK_SERVICE,
    timeout: config.notification.channelTimeout,
  });

  return {
    url,
    isSet: isBotApiSuccess(status, answer),
    status,
    answer,
  };
}
