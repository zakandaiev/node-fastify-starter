import { lockUsers } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { afterCommit, isInTransaction } from '#core/db/transaction.js';
import { readRowAddress, SECRET_FIELD, withRowAddress } from '#core/notification/address.js';
import { findNotificationChannel } from '#core/notification/channels/index.js';
import { findSendableRecipient, isMutedFor } from '#core/notification/recipient.js';
import { renderNotification } from '#core/notification/render.js';
import { findNotificationTemplate } from '#core/notification/templates/index.js';
import { insertOutboxRow, OUTBOX_DEDUP_KEY_MAX_LENGTH, wakeWorkers } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { wakeStreams } from '#core/realtime/bus.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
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

const SIGNATURE = 'notify({ to: { userId, <contact> }, type, payload, channels, dedupKey })';

const USER_FIELD = 'userId';
const DEDUP_KEY_SEPARATOR = ':';

// The key of the row of one channel, as a producer that reads its row back finds it.
export function toChannelDedupKey(dedupKey, channelName) {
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
    || (isNonEmptyString(dedupKey) && channels.every((name) => toChannelDedupKey(dedupKey, name).length <= OUTBOX_DEDUP_KEY_MAX_LENGTH));
}

// null as well as a key left out: the confirmed contact of the user.
function readAddress(to, channel) {
  return channel.contact !== undefined && Object.hasOwn(to, channel.contact)
    ? to[channel.contact] ?? null
    : null;
}

// An address of its own lets a message skip the confirmed contact: only a type written for that, such as a code that
// confirms the address, may take one, and only for a channel listed with it.
function assertAddresses(to, { type, payload, channels }) {
  if (readRowAddress(payload) !== null) {
    throw new TypeError(`${SIGNATURE} takes an address of its own as to.<contact> alone: payload.secret.recipient is where it keeps one`);
  }

  const records = channels.map((name) => findNotificationChannel(name));
  const contacts = records.map((channel) => channel.contact).filter((contact) => contact !== undefined);
  const unknown = Object.keys(to).find((key) => key !== USER_FIELD && !contacts.includes(key));

  if (unknown !== undefined) {
    throw new TypeError(`${SIGNATURE} names to.${unknown}, which no listed channel takes: an address goes with the channel of its kind`);
  }

  const addressed = records.filter((channel) => readAddress(to, channel) !== null);

  if (addressed.length && findNotificationTemplate(type).isAddressable !== true) {
    throw new TypeError(`${SIGNATURE} takes an address of its own only for a type whose template is isAddressable: ${inspect(type)} goes to the confirmed contact of its user`);
  }

  if (addressed.length && !(payload[SECRET_FIELD] === undefined || isObject(payload[SECRET_FIELD]))) {
    throw new TypeError(`${SIGNATURE} requires payload.secret to be a plain object or absent beside an address of its own: the address joins it`);
  }

  addressed.forEach((channel) => {
    if (channel.readRecipient(null, readAddress(to, channel)) === null) {
      throw new TypeError(`${SIGNATURE} requires to.${channel.contact} to be an address of the ${channel.name} channel`);
    }
  });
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

  assertAddresses(to, { type, payload, channels });
}

function readStoredPayload(channel, payload, address = null) {
  if (channel.isImmediate) {
    return omit(payload, [SECRET_FIELD]);
  }

  return address === null
    ? payload
    : withRowAddress(payload, address);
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

// The right to a channel is a confirmed contact, read under the lock of the user, or the address given for the channel.
async function isEligible({ channel, address }, { template, user, config }) {
  if (!isFunction(template[channel.name]) || !channel.isEnabled(config) || isMutedFor(template, channel, user)) {
    return false;
  }

  const recipient = await findSendableRecipient(channel, user, { address, config });

  return recipient !== null;
}

async function insertRow({ channel, address }, {
  userId,
  type,
  payload,
  dedupKey,
}) {
  const id = await insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, {
    userId,
    type,
    channel: channel.name,
    payload: readStoredPayload(channel, payload, address),
    dedupKey: toChannelDedupKey(dedupKey, channel.name),
    isDone: channel.isImmediate,
  });

  return { id, channel };
}

// The address in the form the channel sends to, or null for the confirmed contact.
function toTarget(to, channel) {
  const address = readAddress(to, channel);

  return {
    channel,
    address: address === null
      ? null
      : channel.readRecipient(null, address),
  };
}

async function listEligible(to, records, context) {
  const targets = records.map((channel) => toTarget(to, channel));
  const verdicts = await mapSeries(targets, (target) => isEligible(target, context));

  return targets.filter((target, index) => verdicts[index]);
}

// The wakes wait for the commit: a worker or a stream woken before it finds no row, and the row then waits for the next
// poll or catch-up.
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
  const eligible = await listEligible(to, records, { template, user, config });
  const written = (await mapSeries(eligible, (target) => insertRow(target, notification))).filter((row) => row.id !== null);

  if (written.some((row) => !row.channel.isImmediate)) {
    await afterCommit(() => wakeWorkers(OUTBOX_QUEUE.NOTIFICATIONS));
  }

  if (written.some((row) => row.channel.name === NOTIFICATION_CHANNEL.WEB)) {
    await afterCommit(() => wakeStreams(to.userId));
  }

  return written.map((row) => ({ id: row.id, channel: row.channel.name }));
}
