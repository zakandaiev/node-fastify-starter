import { createQuery } from '#core/db/query.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { convertMsToMicroseconds } from '#utils/date.js';
import { isFunction } from '#utils/type.js';

// The rows of a type this process has no web message for stay out of the lists and the marks alike: in a rolling
// deploy an older process neither shows nor marks what a newer one has written.
const WEB_TYPES = Object.freeze(Object.keys(NOTIFICATION_TEMPLATES).filter((type) => isFunction(NOTIFICATION_TEMPLATES[type].web)));

// The rows of every inbox, and those of one user: the streams read the same rows as the list.
const WEB_ROW_CONDITION = 'channel = :channel AND status = :status AND type IN (:types)';
const INBOX_CONDITION = `user_id = :userId AND ${WEB_ROW_CONDITION}`;
const WEB_ROW_BINDING = Object.freeze({ channel: NOTIFICATION_CHANNEL.WEB, status: OUTBOX_STATUS.SENT, types: WEB_TYPES });

const NOTIFICATION_COLUMNS = 'id, type, payload, read_at, created_at';

const LIST_SQL = `SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE ${INBOX_CONDITION}`;
const FIND_SQL = `SELECT id FROM notifications WHERE id = :id AND ${INBOX_CONDITION}`;
const MARK_SQL = `UPDATE notifications SET read_at = CURRENT_TIMESTAMP(3) WHERE id = :id AND ${INBOX_CONDITION} AND read_at IS NULL`;

// Two statements, not one UPDATE through the inbox: that locks an entry of the index before its row, and the cleanup,
// which holds the row, then waits for the entry to delete it, a deadlock. read_at is in no index: the UPDATE by the
// primary key locks the rows alone, and waits only for those a cleanup holds.
const UNREAD_SQL = `
  SELECT id
  FROM notifications FORCE INDEX (idx_notifications_inbox)
  WHERE ${INBOX_CONDITION} AND read_at IS NULL
`;
const MARK_LIST_SQL = 'UPDATE notifications FORCE INDEX (PRIMARY) SET read_at = CURRENT_TIMESTAMP(3) WHERE id IN (:ids) AND read_at IS NULL';

// The reads of a stream take no lock: they run beside the cleanup, which deletes by the primary key under its own.
const ANCHOR_SQL = `
  SELECT
    CURRENT_TIMESTAMP(3) AS now_at,
    (SELECT created_at FROM notifications WHERE id = :cursorId AND ${INBOX_CONDITION}) AS cursor_at
`;
const NEWEST_SQL = `SELECT id, created_at FROM notifications WHERE ${INBOX_CONDITION} ORDER BY created_at DESC, id DESC LIMIT 1`;
const SINCE_SQL = `
  SELECT ${NOTIFICATION_COLUMNS}
  FROM notifications
  WHERE ${INBOX_CONDITION} AND created_at >= :since
  ORDER BY created_at DESC, id DESC
  LIMIT :limit
`;
const RECENT_SQL = `
  SELECT user_id, id, created_at
  FROM notifications FORCE INDEX (idx_notifications_inbox)
  WHERE user_id IN (:userIds) AND ${WEB_ROW_CONDITION}
`;
const RECENT_SINCE_SQL = `${RECENT_SQL} AND created_at >= :since`;
const RECENT_WINDOW_SQL = `${RECENT_SQL} AND created_at >= CURRENT_TIMESTAMP(3) - INTERVAL :windowMicroseconds MICROSECOND`;

function toInbox(userId) {
  return { ...WEB_ROW_BINDING, userId };
}

// Never cached: the outbox writes the table without moving its version, so a list kept in the cache would never show
// a row made after it.
export async function findNotifications(userId, payload) {
  const query = await createQuery(LIST_SQL, toInbox(userId))
    .filter(notificationSchema, payload)
    .sort(notificationSchema, payload)
    .paginate(payload, { isCursor: true })
    .execute();

  return query.getAll();
}

export async function hasNotification(userId, id) {
  const query = await createQuery(FIND_SQL, { ...toInbox(userId), id }).execute();

  return query.fetch() !== null;
}

// A row read already is not written again: it keeps the moment it was read at.
export async function markRead(userId, id) {
  const query = await createQuery(MARK_SQL, { ...toInbox(userId), id }).execute();

  return query.affectedRows() > 0;
}

export async function markAllRead(userId) {
  const unread = await createQuery(UNREAD_SQL, toInbox(userId)).execute();
  const ids = unread.fetchAll().map((row) => row.id);

  if (!ids.length) {
    return 0;
  }

  const query = await createQuery(MARK_LIST_SQL, { ids }).execute();

  return query.affectedRows();
}

// The moment of the database, and when the row of a cursor was made: null for an id that is no row of the inbox.
export async function findFeedAnchor(userId, cursorId) {
  const query = await createQuery(ANCHOR_SQL, { ...toInbox(userId), cursorId }).execute();

  return query.fetch();
}

export async function findNewestNotification(userId) {
  const query = await createQuery(NEWEST_SQL, toInbox(userId)).execute();

  return query.fetch();
}

// Newest first, as the list goes.
export async function findNotificationsSince(userId, { since, limit }) {
  const query = await createQuery(SINCE_SQL, { ...toInbox(userId), since, limit }).execute();

  return query.fetchAll();
}

// The rows made since a moment of the database, or within a window back from its present one, for the users of many
// streams at once.
export async function findRecentNotificationIds(userIds, { since = null, windowMs = null } = {}) {
  const query = since === null
    ? createQuery(RECENT_WINDOW_SQL, { ...WEB_ROW_BINDING, userIds, windowMicroseconds: convertMsToMicroseconds(windowMs) })
    : createQuery(RECENT_SINCE_SQL, { ...WEB_ROW_BINDING, userIds, since });

  await query.execute();

  return query.fetchAll();
}
