import { createQuery } from '#core/db/query.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { isFunction } from '#utils/type.js';

// The rows of a type this process has no web message for stay out of the lists and the marks alike: in a rolling
// deploy an older process neither shows nor marks what a newer one has written.
const WEB_TYPES = Object.freeze(Object.keys(NOTIFICATION_TEMPLATES).filter((type) => isFunction(NOTIFICATION_TEMPLATES[type].web)));

const INBOX_CONDITION = 'user_id = :userId AND channel = :channel AND status = :status AND type IN (:types)';

const LIST_SQL = `SELECT id, type, payload, read_at, created_at FROM notifications WHERE ${INBOX_CONDITION}`;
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

function toInbox(userId) {
  return {
    userId,
    channel: NOTIFICATION_CHANNEL.WEB,
    status: OUTBOX_STATUS.SENT,
    types: WEB_TYPES,
  };
}

// Never cached: the outbox writes the table without moving its version, so a list kept in the cache would never show
// a row made after it.
export async function findNotifications(userId, payload) {
  const query = await createQuery(LIST_SQL, toInbox(userId))
    .filter(notificationSchema, payload)
    .sort(notificationSchema, payload)
    .paginate(payload)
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
