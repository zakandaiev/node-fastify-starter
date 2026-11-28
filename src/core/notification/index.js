import { lockUsers } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { afterCommit, isInTransaction } from '#core/db/transaction.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { renderNotification } from '#core/notification/render.js';
import { findNotificationTemplate } from '#core/notification/templates/index.js';
import { insertOutboxRow, OUTBOX_DEDUP_KEY_MAX_LENGTH, wakeWorkers } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { mapSeries } from '#utils/async.js';
import { isUuid } from '#utils/id.js';
import { omit } from '#utils/object.js';
import { toJsonTree } from '#utils/serialize.js';
import {
  isFunction,
  isNonEmptyArray,
  isNonEmptyString,
  isObject,
} from '#utils/type.js';
import { inspect } from 'node:util';

const SIGNATURE = 'notify({ to: { userId }, type, payload, channels, dedupKey })';

// The field only a send reads. completeRow() of core/outbox erases it at the final status, which a row written sent
// never passes through.
const SECRET_FIELD = 'secret';
const DEDUP_KEY_SEPARATOR = ':';

function toDedupKey(dedupKey, channelName) {
  return dedupKey === null
    ? null
    : `${dedupKey}${DEDUP_KEY_SEPARATOR}${channelName}`;
}

function isChannelList(channels) {
  return isNonEmptyArray(channels)
    && channels.every((name) => findNotificationChannel(name) !== null)
    && new Set(channels).size === channels.length;
}

function isDedupKey(dedupKey, channels) {
  return dedupKey === null
    || (isNonEmptyString(dedupKey) && channels.every((name) => toDedupKey(dedupKey, name).length <= OUTBOX_DEDUP_KEY_MAX_LENGTH));
}

// An unknown type fails here, never later: a row of it would wait for ever for a worker that knows it.
function assertNotification({
  to,
  type,
  payload,
  channels,
  dedupKey,
}) {
  if (!isObject(to) || !isUuid(to.userId)) {
    throw new TypeError(`${SIGNATURE} requires to.userId, the UUID of the user to notify`);
  }

  if (findNotificationTemplate(type) === null) {
    throw new TypeError(`${SIGNATURE} requires type to be a value of NOTIFICATION_TYPE that has a template: received ${inspect(type)}`);
  }

  if (!isObject(payload)) {
    throw new TypeError(`${SIGNATURE} requires payload to be a plain object, what the template renders`);
  }

  if (!isChannelList(channels)) {
    throw new TypeError(`${SIGNATURE} requires channels to be a non-empty list of distinct values of NOTIFICATION_CHANNEL`);
  }

  if (!isDedupKey(dedupKey, channels)) {
    throw new TypeError(`${SIGNATURE} requires dedupKey to be null or a non-empty text that fits ${OUTBOX_DEDUP_KEY_MAX_LENGTH} characters with ":<channel>" after it`);
  }
}

function readStoredPayload(channel, payload) {
  return channel.isImmediate
    ? omit(payload, [SECRET_FIELD])
    : payload;
}

// A row written sent is rendered only once its user opens the inbox: a template that gives nothing for it fails now,
// with the event, not then.
function assertImmediateMessages(template, channels, { type, payload }) {
  const { defaultLocale } = getContext().config.notification;

  channels
    .filter((channel) => channel.isImmediate && isFunction(template[channel.name]))
    .forEach((channel) => {
      const message = renderNotification({
        type,
        channel: channel.name,
        payload: readStoredPayload(channel, payload),
        locale: defaultLocale,
      });

      if (message === null) {
        throw new TypeError(`${SIGNATURE}: the ${channel.name} template of ${inspect(type)} gave no message, and a row of ${channel.name} is written sent`);
      }
    });
}

// The flow of the event holds this lock already; one that does not takes it here, before the rows that refer to the user,
// as every flow does, and reads the user as committed, not as its snapshot.
async function lockRecipient(userId) {
  const [user = null] = await lockUsers([userId]);

  if (user === null) {
    throw new TypeError(`${SIGNATURE} requires to.userId to be the id of a user: there is no such user`);
  }

  return user;
}

// The right to a channel is a confirmed contact, read under the lock of the user.
function isEligible(channel, { template, user, config }) {
  return isFunction(template[channel.name]) && channel.isEnabled(config) && channel.readRecipient(user) !== null;
}

async function insertRow(channel, {
  userId,
  type,
  payload,
  dedupKey,
}) {
  const id = await insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, {
    userId,
    type,
    channel: channel.name,
    payload: readStoredPayload(channel, payload),
    dedupKey: toDedupKey(dedupKey, channel.name),
    isDone: channel.isImmediate,
  });

  return { id, channel };
}

// The wake waits for the commit: a worker woken before it finds no row, and the row then waits for the next poll.
export async function notify({
  to,
  type,
  payload = {},
  channels,
  dedupKey = null,
} = {}) {
  assertNotification({
    to,
    type,
    payload,
    channels,
    dedupKey,
  });

  if (!isInTransaction()) {
    throw new Error(`${SIGNATURE} runs inside withTransaction(), with the event it tells of`);
  }

  const { config } = getContext();
  const template = findNotificationTemplate(type);
  const records = channels.map((name) => findNotificationChannel(name));
  const notification = {
    userId: to.userId,
    type,
    payload: toJsonTree(payload),
    dedupKey,
  };

  assertImmediateMessages(template, records, notification);

  const user = await lockRecipient(to.userId);
  const eligible = records.filter((channel) => isEligible(channel, { template, user, config }));
  const written = (await mapSeries(eligible, (channel) => insertRow(channel, notification))).filter((row) => row.id !== null);

  if (written.some((row) => !row.channel.isImmediate)) {
    await afterCommit(() => wakeWorkers(OUTBOX_QUEUE.NOTIFICATIONS));
  }

  return written.map((row) => ({ id: row.id, channel: row.channel.name }));
}
