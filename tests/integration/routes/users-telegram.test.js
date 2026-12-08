import { MUTED_FIELDS } from '#core/notification/recipient.js';
import { deriveWebhookSecret } from '#core/telegram/bot-api.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { readRequestId, successBody } from '#root/tests/helper/app.js';
import { TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { NO_STORE } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { textPart } from '#root/tests/helper/multipart.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertForbidden,
  assertNoContent,
  assertNotFound,
  blockByHand,
  describeAudit,
  getMeRequest,
  migrateAndSeed,
  openRouteApp,
  patchMeFormRequest,
  patchMeRequest,
  send,
  signInAs,
} from '#root/tests/helper/route.js';
import { readAppRows, readAudit, readState } from '#root/tests/helper/session.js';
import {
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
  TELEGRAM_BOT_ENV,
  toBotApiPath,
} from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import {
  addToDate,
  convertStringToMs,
  convertStringToSeconds,
  fromUnixSeconds,
  nowUtc,
  parseStrictUtc,
  toDate,
  toUnixSeconds,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { inspect } from 'node:util';

const testRedis = await createTestRedis();
const testDb = await createTestDb();

const SKIP = testRedis.skip || testDb.skip;

const ME_URL = '/api/v1/users/me';
const TELEGRAM_URL = `${ME_URL}/telegram`;
const LINK_URL = `${TELEGRAM_URL}/link`;
const WEBHOOK_URL = '/api/v1/webhooks/telegram';
const CHANNELS_URL = '/api/v1/notifications/channels';

const BOT_SECRET = deriveWebhookSecret(TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN);
const DEEP_LINK_REGEXP = new RegExp(`^https://t\\.me/${TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_USERNAME}\\?start=[A-Za-z0-9_-]{43}$`);
const START_PARAMETER = 'start';

// The settings of SMTP turn the email channel on: the notice of a link goes to a confirmed address too. No worker runs
// here, so nothing is sent there.
const SMTP_ENV = Object.freeze({ APP_SMTP_HOST: 'smtp.example.com', APP_SMTP_PORT: '587', APP_SMTP_FROM: 'noreply@app.test' });

const UK = 'uk';
const MINUTE_MS = convertStringToMs('1m');
const SETTINGS_URL = '/settings/notifications';
const REPLY_FAILED_MESSAGE = 'Telegram reply not sent';

// The clock may step back between two readings, as that of a WSL machine does by a second or two.
const CLOCK_TOLERANCE_MS = 5000;

const LINKED_KEY_PREFIX = 'telegram-linked:';
const UNLINKED_KEY_PREFIX = 'telegram-unlinked:';
const UNDELIVERABLE_KEY_PREFIX = 'telegram-undeliverable:';
const KEY_SEPARATOR = ':';

const TELEGRAM_FIELDS = Object.freeze(['telegramLinkedAt', 'telegramUndeliverableAt']);

const UNLINKED_ROW = Object.freeze({
  telegram_chat_id: null,
  telegram_linked_at: null,
  telegram_undeliverable_at: null,
  telegram_link_hash: null,
  telegram_link_expires_at: null,
});

const GROUP_CHAT = Object.freeze({ id: -1001234567890, type: 'supergroup', title: 'Team' });

const TELEGRAM_ROW_SQL = `
  SELECT telegram_chat_id, telegram_linked_at, telegram_undeliverable_at, telegram_link_hash, telegram_link_expires_at
  FROM users
  WHERE id = :id
`;
const MESSAGES_SQL = 'SELECT channel, type, status, payload, dedup_key FROM notifications WHERE user_id = :userId ORDER BY id';
const CONFIRM_EMAIL_SQL = 'UPDATE users SET email = :email, email_verified_at = CURRENT_TIMESTAMP(3) WHERE id = :id';
const END_LINK_SQL = 'UPDATE users SET telegram_link_expires_at = :endedAt WHERE id = :id';
const MARK_SQL = 'UPDATE users SET telegram_undeliverable_at = CURRENT_TIMESTAMP(3) WHERE id = :id';

// The rows the routes and the webhook write: what is refused leaves each of them as it was.
const STATE_TABLES = Object.freeze([TABLE.USERS, TABLE.AUDIT_LOGS]);
const MESSAGES_STATE_SQL = 'SELECT * FROM notifications ORDER BY id';

// Private chats of users of Telegram, each of its own: the id of one is the id of its user. Updates are counted as
// Telegram counts them.
const counters = { chatId: 6100000000, updateId: 815000000 };

function nextChatId() {
  counters.chatId += 1;

  return counters.chatId;
}

function nextUpdateId() {
  counters.updateId += 1;

  return counters.updateId;
}

// The bot at a receiver of the test, which answers its replies, or at an address nothing takes; the log of the app to a
// sink of the test.
async function openBotApp(t, {
  env = {},
  respond,
  apiUrl,
  ...sections
} = {}) {
  const receiver = await createBotApiReceiver(t, respond);
  const telegram = readTelegramSection(receiver);
  const sink = createLogSink();
  const fastify = await openRouteApp(t, testDb, {
    ...sections,
    env: { ...TELEGRAM_BOT_ENV, ...env },
    notification: {
      telegram: apiUrl === undefined
        ? telegram
        : { ...telegram, providers: { telegram: { ...telegram.providers.telegram, apiUrl } } },
    },
    logger: { level: 'info', stream: sink.stream },
  });

  return { fastify, receiver, sink };
}

function linkRequest() {
  return { method: 'POST', url: LINK_URL };
}

function unlinkRequest() {
  return { method: 'DELETE', url: TELEGRAM_URL };
}

function channelsRequest() {
  return { method: 'GET', url: CHANNELS_URL };
}

function readData(response) {
  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  const body = response.json();

  assert.deepEqual(body, successBody(response, body.data));
  assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);

  return body.data;
}

function readToken(url) {
  return new URL(url).searchParams.get(START_PARAMETER);
}

async function makeLink(fastify, device) {
  return readToken(readData(await send(fastify, device, linkRequest())).url);
}

function privateChatOf(chatId) {
  return { id: chatId, type: 'private', first_name: 'Anna' };
}

// A message as Telegram posts it, with what the route does not read beside what it does: from the user of the chat
// unless the test names another chat; the moment it was sent is now unless the test names another, and a language of
// null is a Telegram that tells none.
function messageUpdate(text, {
  chatId,
  chat = privateChatOf(chatId),
  date = toUnixSeconds(nowUtc()),
  languageCode = 'en',
}) {
  return {
    update_id: nextUpdateId(),
    message: {
      message_id: 1,
      date,
      text,
      chat,
      from: {
        id: chatId,
        is_bot: false,
        first_name: 'Anna',
        ...(languageCode !== null && { language_code: languageCode }),
      },
    },
  };
}

function startUpdate(token, options) {
  const text = token === null
    ? '/start'
    : `/start ${token}`;

  return messageUpdate(text, options);
}

function memberUpdate(status, { chatId, date = toUnixSeconds(nowUtc()) }) {
  return {
    update_id: nextUpdateId(),
    my_chat_member: {
      chat: { id: chatId, type: 'private', first_name: 'Anna' },
      from: { id: chatId, is_bot: false, first_name: 'Anna' },
      date,
      old_chat_member: { status: 'member', user: { id: 1, is_bot: true } },
      new_chat_member: { status, user: { id: 1, is_bot: true } },
    },
  };
}

function postUpdate(fastify, update, secret = BOT_SECRET) {
  return fastify.inject({
    method: 'POST',
    url: WEBHOOK_URL,
    headers: { [HEADER.X_TELEGRAM_BOT_API_SECRET_TOKEN]: secret },
    payload: update,
  });
}

// A chat linked as a user links one: a deep link of the user, Start pressed in the chat.
async function linkChat(fastify, device, chatId = nextChatId()) {
  const update = startUpdate(await makeLink(fastify, device), { chatId });

  assertNoContent(await postUpdate(fastify, update));

  return { chatId, update };
}

async function readTelegramRow(fastify, userId) {
  const [row] = await readAppRows(fastify, TELEGRAM_ROW_SQL, { id: userId });

  return row;
}

function readMessages(fastify, userId) {
  return readAppRows(fastify, MESSAGES_SQL, { userId });
}

async function readMessagesOf(fastify, userId, type) {
  return (await readMessages(fastify, userId)).filter((message) => message.type === type);
}

async function readRecords(fastify, userId) {
  return (await readAudit(fastify, userId)).map((row) => [row.action, row.actor_id, row.meta]);
}

async function readTelegramChannel(fastify, device) {
  return readData(await send(fastify, device, channelsRequest())).find((item) => item.channel === NOTIFICATION_CHANNEL.TELEGRAM);
}

async function readAppState(fastify) {
  return [...await readState(fastify, STATE_TABLES), await readAppRows(fastify, MESSAGES_STATE_SQL)];
}

function toUpdateKey(prefix, update, channel) {
  return `${prefix}${update.update_id}${KEY_SEPARATOR}${channel}`;
}

// The notices of a link of a chat, written for each channel in the order the call names them.
function describeLinkedMessages(update, linkedAt, channels) {
  return channels.map(([channel, status]) => ({
    channel,
    type: NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
    status,
    payload: { linkedAt },
    dedup_key: toUpdateKey(LINKED_KEY_PREFIX, update, channel),
  }));
}

// The notices of an unlink of a chat, in the same order: the row of the chat that leaves keeps its address in its secret,
// and a request of the API, not an update, writes them without a key.
function describeUnlinkedMessages(unlinkedAt, channels, { chatId = null, update = null } = {}) {
  return channels.map(([channel, status]) => ({
    channel,
    type: NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
    status,
    payload: channel === NOTIFICATION_CHANNEL.TELEGRAM
      ? { unlinkedAt, secret: { recipient: String(chatId) } }
      : { unlinkedAt },
    dedup_key: update === null
      ? null
      : toUpdateKey(UNLINKED_KEY_PREFIX, update, channel),
  }));
}

// What the bot said in the chat: the title of each reply, which tells the one from the other.
function readReplies(receiver) {
  return receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE).map(({ body }) => [body.chat_id, body.text.split('\n')[0]]);
}

function toTitleLine(title) {
  return `<b><a href="https://${TEST_ENV.APP_HOST}${SETTINGS_URL}">${title}</a></b>`;
}

// What the bot says to a chat that has to open a link of the app, and to one linked already: in the language of its
// Telegram, and in English for a language of no LOCALE.
function readOpenLinkReply(fastify, languageCode) {
  const app = fastify.config.app.nameFormatted;
  const replies = {
    [UK]: `${toTitleLine('Відкрийте нове посилання')}\n\nЩоб отримувати сповіщення облікового запису ${app} у цьому чаті, відкрийте нове посилання в налаштуваннях сповіщень.`,
  };

  return replies[languageCode] ?? `${toTitleLine('Open a new link')}\n\nTo get the notices of your ${app} account in this chat, open a new link in its notification settings.`;
}

function readLinkedReply(fastify, languageCode) {
  const app = fastify.config.app.nameFormatted;

  return languageCode === UK
    ? `${toTitleLine('Прив’язано Telegram')}\n\nЦей чат тепер отримує сповіщення вашого облікового запису ${app}. Відв’язати його можна в налаштуваннях сповіщень або надіславши тут /stop.`
    : `${toTitleLine('Telegram linked')}\n\nThis chat gets the notices of your ${app} account now. You can unlink it in the notification settings, or by sending /stop here.`;
}

// What the bot says to a chat linked to another account: where the chat may leave it.
function readTakenReply(fastify, languageCode) {
  const app = fastify.config.app.nameFormatted;
  const replies = {
    [UK]: `${toTitleLine('Telegram прив’язано до іншого облікового запису')}\n\nЦей Telegram прив’язано до іншого облікового запису ${app}. Відв’яжіть його там або надішліть тут /stop, а тоді відкрийте нове посилання.`,
  };

  return replies[languageCode] ?? `${toTitleLine('Telegram linked to another account')}\n\nThis Telegram is linked to another account of ${app}. Unlink it there, or send /stop here, then open a new link.`;
}

// What the bot says at once to the chat a blocked account leaves: the text of the notice of the unlink, whose title links
// to the sessions.
function readUnlinkedReply(fastify, languageCode) {
  const app = fastify.config.app.nameFormatted;
  const sessionsUrl = `https://${TEST_ENV.APP_HOST}${fastify.config.notification.links.sessions}`;

  return languageCode === UK
    ? `<b><a href="${sessionsUrl}">Відв’язано Telegram</a></b>\n\nЦей чат більше не отримує сповіщень вашого облікового запису ${app}. Якщо це не ви, завершіть сесії, яких не впізнаєте.`
    : `<b><a href="${sessionsUrl}">Telegram unlinked</a></b>\n\nThis chat no longer gets the notices of your ${app} account. If it was not you, end the sessions you do not recognize.`;
}

function readReplyTexts(receiver) {
  return receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE).map(({ body }) => [body.chat_id, body.text]);
}

function assertWithin(moment, { startedAt, endedAt }) {
  const earliest = toDate(startedAt.getTime() - CLOCK_TOLERANCE_MS);
  const latest = toDate(endedAt.getTime() + CLOCK_TOLERANCE_MS);

  assert.ok(moment instanceof Date && moment >= earliest && moment <= latest, `${inspect(moment)} is not between ${earliest.toISOString()} and ${latest.toISOString()}`);
}

// The moment the notices of an unlink name, within the window of the request or the update that unlinked the chat.
function readUnlinkedAt(notices, window) {
  const unlinkedAt = notices[0]?.payload.unlinkedAt;

  assertWithin(parseStrictUtc(unlinkedAt), window);

  return unlinkedAt;
}

function assertUnlinked(row, linkHash) {
  assert.deepEqual(pick(row, ['telegram_chat_id', 'telegram_linked_at', 'telegram_undeliverable_at', 'telegram_link_hash']), {
    telegram_chat_id: null,
    telegram_linked_at: null,
    telegram_undeliverable_at: null,
    telegram_link_hash: linkHash,
  });
}

describe('POST /api/v1/users/me/telegram/link', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('makes a deep link to the bot of the server: 200 with t.me/<bot>?start=<a token of 43 characters of base64url>, which may not be stored, and the seconds of config.notification.telegram.linkTtl it lasts; the row keeps the SHA-256 in hex of the token and the moment the link ends, linkTtl after the request, and nothing else changes: no chat, no record, no notification', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);
    const { linkTtl } = fastify.config.notification.telegram;
    const startedAt = nowUtc();
    const data = readData(await send(fastify, device, linkRequest()));
    const endedAt = nowUtc();
    const row = await readTelegramRow(fastify, device.userId);

    assert.deepEqual(Object.keys(data), ['url', 'expiresIn']);
    assert.match(data.url, DEEP_LINK_REGEXP);
    assert.equal(data.expiresIn, convertStringToSeconds(linkTtl));
    assertUnlinked(row, sha256(readToken(data.url)));
    assertWithin(row.telegram_link_expires_at, { startedAt: addToDate(startedAt, linkTtl), endedAt: addToDate(endedAt, linkTtl) });
    assert.deepEqual(await readAudit(fastify, device.userId), []);
    assert.deepEqual(await readMessages(fastify, device.userId), []);
  });

  test('ends the link before it with a new one: the token of the first then links nothing, and the bot tells its chat to open a new link, while the token of the second links that chat', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const [first, second] = await mapSeries([1, 2], () => makeLink(fastify, device));
    const chatId = nextChatId();
    const refused = await postUpdate(fastify, startUpdate(first, { chatId }));
    const afterFirst = await readTelegramRow(fastify, device.userId);
    const linked = await postUpdate(fastify, startUpdate(second, { chatId }));

    [refused, linked].forEach((response) => assertNoContent(response));
    assert.notEqual(first, second);
    assertUnlinked(afterFirst, sha256(second));
    assert.deepEqual(pick(await readTelegramRow(fastify, device.userId), ['telegram_chat_id', 'telegram_link_hash']), { telegram_chat_id: chatId, telegram_link_hash: null });
    assert.deepEqual(readReplies(receiver), [[String(chatId), toTitleLine('Open a new link')]]);
  });

  test('refuses a user blocked outside the API with a token still alive, the link as the unlink, with 403, and nothing is written', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);

    await linkChat(fastify, device);
    await blockByHand(fastify, device.userId);

    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries([linkRequest(), unlinkRequest()], (request) => send(fastify, device, request));

    responses.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readAppState(fastify), stateBefore);
  });

  test('is not there while the server has no bot, nor is the webhook of the bot: both answer 404, while the unlink is there and answers 204', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const device = await signInAs(fastify);
    const link = await send(fastify, device, linkRequest());
    const update = await postUpdate(fastify, startUpdate(null, { chatId: nextChatId() }));
    const unlink = await send(fastify, device, unlinkRequest());

    [link, update].forEach((response) => assertNotFound(response));
    assertNoContent(unlink);
  });
});

describe('POST /api/v1/webhooks/telegram: /start of a deep link', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('links the chat a live link is opened in: 204, the row holds the chat and the moment it was linked, no mark and no link, as GET /me shows; one record of user.contact_confirm of telegram, changed, made by the user, with no address, since Telegram sent the request; the notice of the link in the inbox, and pending to the confirmed email and to the chat itself, with that moment; the bot says nothing else, the channels tell the chat reachable, and no line of the log holds the chat', async (t) => {
    const { fastify, receiver, sink } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);

    await readAppRows(fastify, CONFIRM_EMAIL_SQL, { id: device.userId, email: `${device.userId}@mail.test` });

    const chatId = nextChatId();
    const update = startUpdate(await makeLink(fastify, device), { chatId });
    const startedAt = nowUtc();
    const response = await postUpdate(fastify, update);
    const endedAt = nowUtc();
    const row = await readTelegramRow(fastify, device.userId);
    const me = readData(await send(fastify, device, getMeRequest()));
    const linkedAt = row.telegram_linked_at.toISOString();

    assertNoContent(response);
    assert.deepEqual(pick(row, ['telegram_chat_id', 'telegram_undeliverable_at', 'telegram_link_hash', 'telegram_link_expires_at']), {
      telegram_chat_id: chatId,
      telegram_undeliverable_at: null,
      telegram_link_hash: null,
      telegram_link_expires_at: null,
    });
    assertWithin(row.telegram_linked_at, { startedAt, endedAt });
    assert.deepEqual(pick(me, TELEGRAM_FIELDS), { telegramLinkedAt: linkedAt, telegramUndeliverableAt: null });
    assert.deepEqual(await readAudit(fastify, device.userId), [{
      ...describeAudit(response, device.userId, {
        action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
        entityType: TABLE.USERS,
        entityId: device.userId,
        meta: { contactType: NOTIFICATION_CHANNEL.TELEGRAM, isChanged: true },
      }),
      ip: null,
    }]);
    assert.deepEqual(await readMessages(fastify, device.userId), describeLinkedMessages(update, linkedAt, [
      [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
      [NOTIFICATION_CHANNEL.EMAIL, OUTBOX_STATUS.PENDING],
      [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
    ]));
    assert.deepEqual(receiver.requests, []);
    assert.deepEqual(await readTelegramChannel(fastify, device), {
      channel: NOTIFICATION_CHANNEL.TELEGRAM,
      isMutable: true,
      isMuted: false,
      isReachable: true,
    });
    assert.equal(JSON.stringify(sink.lines).includes(String(chatId)), false);
  });

  test('judges the link at the moment the user pressed Start, not at the one its update came: past the end of the link a /start is refused, the bot telling the chat in the language of its user to open a new link, and nothing is written; one sent before that end, as an update Telegram sends again comes later, links the chat', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const token = await makeLink(fastify, device);
    const endedAt = toDate(nowUtc().getTime() - MINUTE_MS);
    const chatId = nextChatId();

    await readAppRows(fastify, END_LINK_SQL, { id: device.userId, endedAt });

    const late = await postUpdate(fastify, startUpdate(token, { chatId, languageCode: UK }));
    const afterLate = await readTelegramRow(fastify, device.userId);
    const early = await postUpdate(fastify, startUpdate(token, { chatId, date: toUnixSeconds(endedAt) - 1 }));

    [late, early].forEach((response) => assertNoContent(response));
    assertUnlinked(afterLate, sha256(token));
    assert.equal((await readTelegramRow(fastify, device.userId)).telegram_chat_id, chatId);
    assert.deepEqual(readReplies(receiver), [[String(chatId), toTitleLine('Відкрийте нове посилання')]]);
    assert.deepEqual(await readRecords(fastify, device.userId), [
      [AUDIT_ACTION.USER_CONTACT_CONFIRM, device.userId, { contactType: NOTIFICATION_CHANNEL.TELEGRAM, isChanged: true }],
    ]);
  });

  test('never moves a chat of another account: the bot tells the chat in the language of its Telegram, each of LOCALE, that this Telegram is linked to another account, to unlink it there or send /stop, both rows stay as they were, and the link stays live for a chat of the user\'s own', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const [holder, device] = await mapSeries([1, 2], () => signInAs(fastify));
    const { chatId } = await linkChat(fastify, holder);
    const token = await makeLink(fastify, device);
    const holderBefore = await readTelegramRow(fastify, holder.userId);
    const refused = await mapSeries(Object.values(LOCALE), (languageCode) => postUpdate(fastify, startUpdate(token, { chatId, languageCode })));
    const deviceAfter = await readTelegramRow(fastify, device.userId);
    const ownChatId = nextChatId();
    const own = await postUpdate(fastify, startUpdate(token, { chatId: ownChatId }));

    [...refused, own].forEach((response) => assertNoContent(response));
    assert.deepEqual(await readTelegramRow(fastify, holder.userId), holderBefore);
    assertUnlinked(deviceAfter, sha256(token));
    assert.equal((await readTelegramRow(fastify, device.userId)).telegram_chat_id, ownChatId);
    assert.deepEqual(readReplyTexts(receiver), Object.values(LOCALE).map((languageCode) => [String(chatId), readTakenReply(fastify, languageCode)]));
  });

  test('takes the chat linked already, opened by a new link, for no change but the moment of the link: 204, the moment moves to the update, as GET /me shows a page that polls it, the mark of a blocked bot goes with the link and the rest of the row stays, one more record tells no change, and no notice is written: the bot tells the chat it is linked', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const { chatId } = await linkChat(fastify, device);
    const linkedBefore = await readTelegramRow(fastify, device.userId);

    await readAppRows(fastify, MARK_SQL, { id: device.userId });

    const messagesBefore = await readMessages(fastify, device.userId);
    const update = startUpdate(await makeLink(fastify, device), { chatId });
    const startedAt = nowUtc();
    const response = await postUpdate(fastify, update);
    const endedAt = nowUtc();
    const row = await readTelegramRow(fastify, device.userId);
    const me = readData(await send(fastify, device, getMeRequest()));

    assertNoContent(response);
    assertWithin(row.telegram_linked_at, { startedAt, endedAt });
    assert.deepEqual({ ...row, telegram_linked_at: linkedBefore.telegram_linked_at }, linkedBefore);
    assert.deepEqual(pick(me, TELEGRAM_FIELDS), { telegramLinkedAt: row.telegram_linked_at.toISOString(), telegramUndeliverableAt: null });
    assert.deepEqual(await readRecords(fastify, device.userId), [true, false].map((isChanged) => [
      AUDIT_ACTION.USER_CONTACT_CONFIRM,
      device.userId,
      { contactType: NOTIFICATION_CHANNEL.TELEGRAM, isChanged },
    ]));
    assert.deepEqual(await readMessages(fastify, device.userId), messagesBefore);
    assert.deepEqual(readReplyTexts(receiver), [[String(chatId), readLinkedReply(fastify, 'en')]]);
  });

  test('answers a bare /start in a linked chat, which Restart sends once the bot is unblocked, and the link that linked it opened once more, with what the chat heard once linked, in the language of the Telegram of its user: its notices come there, and where to unlink it; nothing is written', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const token = await makeLink(fastify, device);
    const chatId = nextChatId();

    assertNoContent(await postUpdate(fastify, startUpdate(token, { chatId })));

    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries([[null, UK], [token, 'en']], ([start, languageCode]) => postUpdate(fastify, startUpdate(start, { chatId, languageCode })));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readAppState(fastify), stateBefore);
    assert.deepEqual(readReplyTexts(receiver), [[String(chatId), readLinkedReply(fastify, UK)], [String(chatId), readLinkedReply(fastify, 'en')]]);
  });

  test('takes a bare /start, which Restart sends once the bot is unblocked, and the link that linked the chat opened once more, in a linked chat marked blocked for proof the bot is unblocked: the mark goes each time, nothing else is written, and the chat hears it is linked', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const token = await makeLink(fastify, device);
    const chatId = nextChatId();

    assertNoContent(await postUpdate(fastify, startUpdate(token, { chatId })));

    const linkedRow = await readTelegramRow(fastify, device.userId);
    const recordsBefore = await readRecords(fastify, device.userId);
    const messagesBefore = await readMessages(fastify, device.userId);
    const results = await mapSeries([null, token], async (start) => {
      await readAppRows(fastify, MARK_SQL, { id: device.userId });

      const marked = await readTelegramRow(fastify, device.userId);
      const response = await postUpdate(fastify, startUpdate(start, { chatId }));

      return { marked, response, row: await readTelegramRow(fastify, device.userId) };
    });

    results.forEach(({ marked, response, row }) => {
      assertNoContent(response);
      assert.ok(marked.telegram_undeliverable_at instanceof Date, inspect(marked));
      assert.deepEqual(row, linkedRow);
    });
    assert.deepEqual(await readRecords(fastify, device.userId), recordsBefore);
    assert.deepEqual(await readMessages(fastify, device.userId), messagesBefore);
    assert.deepEqual(readReplyTexts(receiver), [[String(chatId), readLinkedReply(fastify, 'en')], [String(chatId), readLinkedReply(fastify, 'en')]]);
  });

  // Every language of LOCALE: the replies of the bot live apart from the templates, and a language added without them
  // fails here alone.
  test('answers a bare /start in a chat no user has linked with one reply of the bot, in the language of the Telegram of the sender, each of LOCALE or else English, that names the app and links to the notification settings, as HTML without a preview', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const chatId = nextChatId();
    const languages = [...Object.values(LOCALE), 'de', null];
    const responses = await mapSeries(languages, (languageCode) => postUpdate(fastify, startUpdate(null, { chatId, languageCode })));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE).map(({ path, body }) => [path, body]), languages.map((languageCode) => [
      toBotApiPath(BOT_API_METHOD.SEND_MESSAGE),
      {
        chat_id: String(chatId),
        text: readOpenLinkReply(fastify, languageCode),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      },
    ]));
  });

  test('takes a reply that the Bot API refuses, or that nothing takes, for no failure of the update: 204 all the same, and a warn line of the reply that holds neither the token nor the chat', async (t) => {
    const apps = await mapSeries([
      { respond: () => BOT_API_REFUSALS.UNAVAILABLE },
      { respond: () => BOT_API_REFUSALS.BLOCKED },
      { apiUrl: `http://127.0.0.1:${await getFreePort()}` },
    ], (options) => openBotApp(t, options));
    const chatId = nextChatId();
    const responses = await mapSeries(apps, ({ fastify }) => postUpdate(fastify, startUpdate(null, { chatId })));

    responses.forEach((response) => assertNoContent(response));
    apps.forEach(({ sink }, index) => {
      const told = JSON.stringify(sink.lines);

      assert.deepEqual(
        findLogLines(sink, REPLY_FAILED_MESSAGE).map((line) => [line.level, line.requestId, line.telegram]),
        [[LOG_LEVEL.WARN, readRequestId(responses[index]), { reply: 'open-link' }]],
      );
      assert.deepEqual([TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN, String(chatId)].filter((secret) => told.includes(secret)), []);
    });
  });

  test('replaces the chat linked with another one a new link is opened in: the other chat at a later moment, a record of the change, the notice of the link again, to the inbox and to the chat that is linked now, and the notice of the unlink to the chat it replaces alone, at the address of that chat, at the moment of the new link and keyed by its update', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);
    const first = await linkChat(fastify, device);
    const firstRow = await readTelegramRow(fastify, device.userId);
    const second = await linkChat(fastify, device);
    const secondRow = await readTelegramRow(fastify, device.userId);
    const secondLinkedAt = secondRow.telegram_linked_at.toISOString();

    assert.notEqual(first.chatId, second.chatId);
    assert.equal(secondRow.telegram_chat_id, second.chatId);
    assert.ok(secondRow.telegram_linked_at.getTime() >= firstRow.telegram_linked_at.getTime() - CLOCK_TOLERANCE_MS, inspect(secondRow.telegram_linked_at));
    assert.deepEqual((await readRecords(fastify, device.userId)).map(([, , meta]) => meta.isChanged), [true, true]);
    assert.deepEqual(await readMessages(fastify, device.userId), [
      ...describeLinkedMessages(first.update, firstRow.telegram_linked_at.toISOString(), [
        [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
        [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
      ]),
      ...describeLinkedMessages(second.update, secondLinkedAt, [
        [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
        [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
      ]),
      ...describeUnlinkedMessages(secondLinkedAt, [[NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING]], { chatId: first.chatId, update: second.update }),
    ]);
  });

  test('tells a chat the bot is blocked in nothing once another chat replaces it: the notices of the new link alone are written', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);

    await linkChat(fastify, device);
    await readAppRows(fastify, MARK_SQL, { id: device.userId });

    const messagesBefore = await readMessages(fastify, device.userId);
    const second = await linkChat(fastify, device);
    const secondRow = await readTelegramRow(fastify, device.userId);

    assert.deepEqual(pick(secondRow, ['telegram_chat_id', 'telegram_undeliverable_at']), { telegram_chat_id: second.chatId, telegram_undeliverable_at: null });
    assert.deepEqual(await readMessages(fastify, device.userId), [
      ...messagesBefore,
      ...describeLinkedMessages(second.update, secondRow.telegram_linked_at.toISOString(), [
        [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
        [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
      ]),
    ]);
  });

  test('answers a bare /start, a token no link has and the live link of a user blocked since with the reply to open a new link, and writes nothing; an update without the secret is 401 and links nothing either', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const token = await makeLink(fastify, device);
    const chatId = nextChatId();
    const forged = await postUpdate(fastify, startUpdate(token, { chatId }), deriveWebhookSecret('123456789:another-token_of-another-bot'));

    await blockByHand(fastify, device.userId);

    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries([null, 'NoSuchLinkToken_0123456789', token], (start) => postUpdate(fastify, startUpdate(start, { chatId })));

    assert.equal(forged.statusCode, HTTP_STATUS.UNAUTHORIZED);
    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readAppState(fastify), stateBefore);
    assertUnlinked(await readTelegramRow(fastify, device.userId), sha256(token));
    assert.deepEqual(readReplies(receiver), responses.map(() => [String(chatId), toTitleLine('Open a new link')]));
  });
});

describe('POST /api/v1/webhooks/telegram: the bot blocked and unblocked', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('a block of the bot in a linked chat marks it at the moment Telegram gives, once: one notice to the inbox alone with an empty payload, a second block and the same update sent again write nothing; the chat is unreachable meanwhile, and an unblock clears the mark, a second one writing nothing', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const { chatId } = await linkChat(fastify, device);
    const blockedAt = toUnixSeconds(nowUtc()) - 1;
    const kicked = memberUpdate('kicked', { chatId, date: blockedAt });
    const marked = await mapSeries([kicked, kicked, memberUpdate('kicked', { chatId })], (update) => postUpdate(fastify, update));
    const markedRow = await readTelegramRow(fastify, device.userId);
    const me = readData(await send(fastify, device, getMeRequest()));
    const whileMarked = await readTelegramChannel(fastify, device);
    const notices = await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE);
    const cleared = await mapSeries([memberUpdate('member', { chatId }), memberUpdate('member', { chatId })], (update) => postUpdate(fastify, update));

    [...marked, ...cleared].forEach((response) => assertNoContent(response));
    assert.deepEqual(markedRow.telegram_undeliverable_at, fromUnixSeconds(blockedAt));
    assert.equal(me.telegramUndeliverableAt, fromUnixSeconds(blockedAt).toISOString());
    assert.equal(whileMarked.isReachable, false);
    assert.deepEqual(notices, [{
      channel: NOTIFICATION_CHANNEL.WEB,
      type: NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE,
      status: OUTBOX_STATUS.SENT,
      payload: {},
      dedup_key: toUpdateKey(UNDELIVERABLE_KEY_PREFIX, kicked, NOTIFICATION_CHANNEL.WEB),
    }]);
    assert.deepEqual(await readTelegramRow(fastify, device.userId), { ...markedRow, telegram_undeliverable_at: null });
    assert.equal((await readTelegramChannel(fastify, device)).isReachable, true);
    assert.deepEqual(await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE), notices);
    assert.deepEqual(receiver.requests, []);
  });

  test('a block or an unblock of the bot in a chat no user has linked is answered 204 and writes nothing', async (t) => {
    const { fastify } = await openBotApp(t);
    const chatId = nextChatId();
    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries(['kicked', 'member'], (status) => postUpdate(fastify, memberUpdate(status, { chatId })));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readAppState(fastify), stateBefore);
  });
});

describe('POST /api/v1/webhooks/telegram: /stop', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('unlinks a private chat from the account that holds it, though the bot is marked blocked there, which the command proves wrong: 204, the row as DELETE leaves it, one record of user.contact_remove of telegram with no actor and no address, since Telegram sent the update, and the notice of the unlink, keyed by the update, to the inbox, the confirmed email and the chat itself at its address; the bot says nothing itself, and a new link of the user then links that chat again', async (t) => {
    const { fastify, receiver } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);

    await readAppRows(fastify, CONFIRM_EMAIL_SQL, { id: device.userId, email: `${device.userId}@mail.test` });

    const { chatId } = await linkChat(fastify, device);

    await readAppRows(fastify, MARK_SQL, { id: device.userId });
    await makeLink(fastify, device);

    const update = messageUpdate('/stop', { chatId });
    const startedAt = nowUtc();
    const response = await postUpdate(fastify, update);
    const endedAt = nowUtc();
    const row = await readTelegramRow(fastify, device.userId);
    const [, removal, ...others] = await readAudit(fastify, device.userId);
    const notices = await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED);

    await linkChat(fastify, device, chatId);

    assertNoContent(response);
    assert.deepEqual(row, UNLINKED_ROW);
    assert.deepEqual([removal, others], [{
      ...describeAudit(response, null, {
        action: AUDIT_ACTION.USER_CONTACT_REMOVE,
        entityType: TABLE.USERS,
        entityId: device.userId,
        meta: { contactType: NOTIFICATION_CHANNEL.TELEGRAM },
      }),
      ip: null,
    }, []]);
    assert.deepEqual(notices, describeUnlinkedMessages(readUnlinkedAt(notices, { startedAt, endedAt }), [
      [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
      [NOTIFICATION_CHANNEL.EMAIL, OUTBOX_STATUS.PENDING],
      [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
    ], { chatId, update }));
    assert.equal((await readTelegramRow(fastify, device.userId)).telegram_chat_id, chatId);
    assert.deepEqual(receiver.requests, []);
  });

  test('tells /stop in the chat of an account blocked since at once, in the language of the Telegram of its user, with the text of the notice of the unlink: the outbox sends nothing for a blocked account, so the chat gets no row of it, the inbox and the confirmed email do; the row and the record as for an active account', async (t) => {
    const { fastify, receiver } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);

    await readAppRows(fastify, CONFIRM_EMAIL_SQL, { id: device.userId, email: `${device.userId}@mail.test` });

    const { chatId } = await linkChat(fastify, device);

    await blockByHand(fastify, device.userId);

    const updates = [UK, 'en'].map((languageCode) => messageUpdate('/stop', { chatId, languageCode }));
    const startedAt = nowUtc();
    const [response, repeated] = await mapSeries(updates, (update) => postUpdate(fastify, update));
    const endedAt = nowUtc();
    const [, removal, ...others] = await readAudit(fastify, device.userId);
    const notices = await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED);

    [response, repeated].forEach((answer) => assertNoContent(answer));
    assert.deepEqual(await readTelegramRow(fastify, device.userId), UNLINKED_ROW);
    assert.deepEqual([removal, others], [{
      ...describeAudit(response, null, {
        action: AUDIT_ACTION.USER_CONTACT_REMOVE,
        entityType: TABLE.USERS,
        entityId: device.userId,
        meta: { contactType: NOTIFICATION_CHANNEL.TELEGRAM },
      }),
      ip: null,
    }, []]);
    assert.deepEqual(notices, describeUnlinkedMessages(readUnlinkedAt(notices, { startedAt, endedAt }), [
      [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
      [NOTIFICATION_CHANNEL.EMAIL, OUTBOX_STATUS.PENDING],
    ], { update: updates[0] }));
    assert.deepEqual(readReplyTexts(receiver), [
      [String(chatId), readUnlinkedReply(fastify, UK)],
      [String(chatId), readOpenLinkReply(fastify, 'en')],
    ]);
  });

  test('answers /stop in a chat no account holds with the reply to open a new link, in the language of the Telegram of its user, and writes nothing; /stop named for the bot, in a linked chat, and /stop in a group, from the user of a linked chat, get no reply and unlink nothing', async (t) => {
    const { fastify, receiver } = await openBotApp(t);
    const device = await signInAs(fastify);
    const { chatId } = await linkChat(fastify, device);
    const freeChatId = nextChatId();
    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries([
      messageUpdate('/stop', { chatId: freeChatId, languageCode: UK }),
      messageUpdate('/stop', { chatId: freeChatId }),
      messageUpdate(`/stop@${TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_USERNAME}`, { chatId }),
      messageUpdate('/stop', { chatId, chat: GROUP_CHAT }),
    ], (update) => postUpdate(fastify, update));

    responses.forEach((response) => assertNoContent(response));
    assert.deepEqual(await readAppState(fastify), stateBefore);
    assert.deepEqual(readReplyTexts(receiver), [UK, 'en'].map((languageCode) => [String(freeChatId), readOpenLinkReply(fastify, languageCode)]));
  });
});

describe('DELETE /api/v1/users/me/telegram', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('unlinks the chat: 204, the chat, the moment it was linked, the mark of a blocked bot and a link not yet used are gone, as GET /me shows, and one record of user.contact_remove names the channel alone; the notice of the unlink goes to the inbox and the confirmed email, never to a chat the bot is blocked in; repeated, and for a user who never linked a chat, it answers 204 and writes nothing, and a /start in that chat then hears it needs a new link', async (t) => {
    const { fastify, receiver } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);
    const stranger = await signInAs(fastify);

    await readAppRows(fastify, CONFIRM_EMAIL_SQL, { id: device.userId, email: `${device.userId}@mail.test` });

    const { chatId } = await linkChat(fastify, device);

    await readAppRows(fastify, MARK_SQL, { id: device.userId });
    await makeLink(fastify, device);

    const startedAt = nowUtc();
    const response = await send(fastify, device, unlinkRequest());
    const endedAt = nowUtc();
    const me = readData(await send(fastify, device, getMeRequest()));
    const [, removal] = await readAudit(fastify, device.userId);
    const notices = await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED);

    assertNoContent(response);
    assert.deepEqual(await readTelegramRow(fastify, device.userId), UNLINKED_ROW);
    assert.deepEqual(pick(me, TELEGRAM_FIELDS), { telegramLinkedAt: null, telegramUndeliverableAt: null });
    assert.deepEqual(removal, describeAudit(response, device.userId, {
      action: AUDIT_ACTION.USER_CONTACT_REMOVE,
      entityType: TABLE.USERS,
      entityId: device.userId,
      meta: { contactType: NOTIFICATION_CHANNEL.TELEGRAM },
    }));
    assert.deepEqual(notices, describeUnlinkedMessages(readUnlinkedAt(notices, { startedAt, endedAt }), [
      [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
      [NOTIFICATION_CHANNEL.EMAIL, OUTBOX_STATUS.PENDING],
    ]));
    assert.equal((await readTelegramChannel(fastify, device)).isReachable, false);

    const stateBefore = await readAppState(fastify);
    const repeated = await mapSeries([device, stranger], (actor) => send(fastify, actor, unlinkRequest()));

    repeated.forEach((answer) => assertNoContent(answer));
    assert.deepEqual(await readAppState(fastify), stateBefore);
    assertNoContent(await postUpdate(fastify, startUpdate(null, { chatId })));
    assert.deepEqual(readReplies(receiver), [[String(chatId), toTitleLine('Open a new link')]]);
  });

  test('tells the unlink to the chat itself while the bot is not blocked there: a row of the chat at the address of the chat that left, beside those of the inbox and the confirmed email, all without a key, at the moment of the request', async (t) => {
    const { fastify, receiver } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);

    await readAppRows(fastify, CONFIRM_EMAIL_SQL, { id: device.userId, email: `${device.userId}@mail.test` });

    const { chatId } = await linkChat(fastify, device);
    const startedAt = nowUtc();
    const response = await send(fastify, device, unlinkRequest());
    const endedAt = nowUtc();
    const notices = await readMessagesOf(fastify, device.userId, NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED);

    assertNoContent(response);
    assert.deepEqual(await readTelegramRow(fastify, device.userId), UNLINKED_ROW);
    assert.deepEqual(notices, describeUnlinkedMessages(readUnlinkedAt(notices, { startedAt, endedAt }), [
      [NOTIFICATION_CHANNEL.WEB, OUTBOX_STATUS.SENT],
      [NOTIFICATION_CHANNEL.EMAIL, OUTBOX_STATUS.PENDING],
      [NOTIFICATION_CHANNEL.TELEGRAM, OUTBOX_STATUS.PENDING],
    ], { chatId }));
    assert.deepEqual(receiver.requests, []);
  });

  test('takes away a link not yet used of a user who has no chat: the token links nothing after it, and nothing is recorded', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);
    const token = await makeLink(fastify, device);

    assertNoContent(await send(fastify, device, unlinkRequest()));
    assertUnlinked(await readTelegramRow(fastify, device.userId), null);
    assertNoContent(await postUpdate(fastify, startUpdate(token, { chatId: nextChatId() })));
    assertUnlinked(await readTelegramRow(fastify, device.userId), null);
    assert.deepEqual(await readAudit(fastify, device.userId), []);
  });
});

describe('PATCH /api/v1/users/me: the switches of the channels', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('turns a switch on and off as JSON and as a form: 200 with the user, as GET /me shows, and GET /notifications/channels then tells each muted channel muted, the inbox never; nothing is recorded', async (t) => {
    const { fastify } = await openBotApp(t, { env: SMTP_ENV });
    const device = await signInAs(fastify);
    const muted = readData(await send(fastify, device, patchMeRequest({ isEmailMuted: true, isTelegramMuted: true })));
    const channels = readData(await send(fastify, device, channelsRequest()));
    const unmuted = readData(await send(fastify, device, patchMeFormRequest([textPart('isTelegramMuted', 'false'), textPart('isSmsMuted', 'true')])));
    const me = readData(await send(fastify, device, getMeRequest()));
    const channelsAfter = readData(await send(fastify, device, channelsRequest()));

    assert.deepEqual(pick(muted, MUTED_FIELDS), {
      isEmailMuted: true,
      isSmsMuted: false,
      isTelegramMuted: true,
      isPushMuted: false,
    });
    assert.deepEqual(pick(unmuted, MUTED_FIELDS), {
      isEmailMuted: true,
      isSmsMuted: true,
      isTelegramMuted: false,
      isPushMuted: false,
    });
    assert.deepEqual(me, unmuted);
    assert.deepEqual(channels.map((item) => [item.channel, item.isMutable, item.isMuted]), [
      [NOTIFICATION_CHANNEL.WEB, false, false],
      [NOTIFICATION_CHANNEL.EMAIL, true, true],
      [NOTIFICATION_CHANNEL.TELEGRAM, true, true],
    ]);
    assert.deepEqual(channelsAfter.map((item) => [item.channel, item.isMuted]), [
      [NOTIFICATION_CHANNEL.WEB, false],
      [NOTIFICATION_CHANNEL.EMAIL, true],
      [NOTIFICATION_CHANNEL.TELEGRAM, false],
    ]);
    assert.deepEqual(await readAudit(fastify, device.userId), []);
  });

  test('a switch that is not true or false answers 422 on its field and writes nothing', async (t) => {
    const { fastify } = await openBotApp(t);
    const device = await signInAs(fastify);
    const stateBefore = await readAppState(fastify);
    const responses = await mapSeries([{ isEmailMuted: null }, { isSmsMuted: 'yes' }, { isTelegramMuted: 1 }], (payload) => send(fastify, device, patchMeRequest(payload)));

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json().validation.map((entry) => [entry.column, entry.operator])]), [
      [HTTP_STATUS.UNPROCESSABLE_ENTITY, [['isEmailMuted', 'type']]],
      [HTTP_STATUS.UNPROCESSABLE_ENTITY, [['isSmsMuted', 'type']]],
      [HTTP_STATUS.UNPROCESSABLE_ENTITY, [['isTelegramMuted', 'type']]],
    ]);
    assert.deepEqual(await readAppState(fastify), stateBefore);
  });
});
