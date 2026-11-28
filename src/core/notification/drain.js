import { alert } from '#core/alert/index.js';
import { getContext } from '#core/context/index.js';
import { getDb } from '#core/db/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { findNotificationChannel, listSendingChannels } from '#core/notification/channels/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { renderNotification } from '#core/notification/render.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { createOutboxDrain, OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { USER_STATUS } from '#enums/user-status.js';
import { rowToCamel } from '#utils/case.js';

// Why a row was cancelled, as its last_error keeps it; a refusal of the recipient keeps the reason of its channel.
export const NOTIFICATION_CANCEL_REASON = Object.freeze({
  USER_GONE: 'user-gone',
  USER_BLOCKED: 'user-blocked',
  NO_RECIPIENT: 'no-recipient',
  UNSUPPORTED: 'unsupported',
});

// As the user is at the moment of the send, not as notify() found them: blocked or unconfirmed meanwhile, they get nothing.
const USER_SQL = 'SELECT status, email, email_verified_at, locale, timezone FROM users WHERE id = :id';

const KEY_SEPARATOR = ':';

// A refusal of the recipient is a warning: one address is lost, not the channel. A refusal of the app is told at its
// first attempt, not after the last: until somebody fixes the settings, every message of the channel waits.
const FAILURE_ALERTS = Object.freeze({
  [CHANNEL_FAILURE.PERMANENT]: Object.freeze({
    title: 'Notification refused by its recipient',
    key: 'notification-recipient',
    throttleClass: THROTTLE_CLASS.WARNING,
    message: 'The recipient refused the notification: it is cancelled, the same message would be refused again',
  }),
  [CHANNEL_FAILURE.REFUSED]: Object.freeze({
    title: 'Notification channel refused the app',
    key: 'notification-refused',
    throttleClass: THROTTLE_CLASS.FAILURE,
    message: 'The channel refused the app: the notification is retried by its backoff, the settings of the channel need a person',
  }),
});

function readFilter() {
  return {
    types: Object.keys(NOTIFICATION_TEMPLATES),
    channels: listSendingChannels(getContext().config),
  };
}

async function readUser(userId) {
  const { rows } = await getDb().query(USER_SQL, { id: userId });

  return rows.length
    ? rowToCamel(rows[0])
    : null;
}

function cancel(reason) {
  return { status: OUTBOX_OUTCOME.CANCELLED, reason };
}

async function alertFailure(row, { kind, reason }, error) {
  if (!Object.hasOwn(FAILURE_ALERTS, kind)) {
    return false;
  }

  const notice = FAILURE_ALERTS[kind];

  await alert({
    title: notice.title,
    dedupeKey: [notice.key, row.channel, reason].join(KEY_SEPARATOR),
    throttleClass: notice.throttleClass,
    error: {
      message: notice.message,
      table: OUTBOX_QUEUE.NOTIFICATIONS.table,
      id: row.id,
      type: row.type,
      channel: row.channel,
      reason,
      attempts: row.attempts,
      cause: error,
    },
  });

  return true;
}

// The cause the alert of a row that fails for good is deduped by: what the channel made of the error, never the reply of
// the server, which names the recipient and the session.
function readFailureCause({ kind, reason }, error) {
  return [kind, reason ?? error?.code, error?.responseCode].join(KEY_SEPARATOR);
}

async function readFailure(channel, row, error) {
  const failure = channel.classify(error);

  await alertFailure(row, failure, error);

  return failure.kind === CHANNEL_FAILURE.PERMANENT
    ? cancel(failure.reason)
    : { status: OUTBOX_OUTCOME.RETRY, error, cause: readFailureCause(failure, error) };
}

async function send(channel, row, { message, recipient }) {
  try {
    await channel.send(message, recipient);
  } catch (error) {
    return readFailure(channel, row, error);
  }

  return { status: OUTBOX_OUTCOME.SUCCESS };
}

// A template that throws is a temporary failure, which the drain retries: the next release may fix it.
async function processRow(row) {
  const user = await readUser(row.userId);

  if (user === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.USER_GONE);
  }

  if (user.status !== USER_STATUS.ACTIVE) {
    return cancel(NOTIFICATION_CANCEL_REASON.USER_BLOCKED);
  }

  const channel = findNotificationChannel(row.channel);
  const recipient = channel.readRecipient(user);

  if (recipient === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.NO_RECIPIENT);
  }

  const message = renderNotification({
    type: row.type,
    channel: row.channel,
    payload: row.payload,
    locale: resolveLocale(user.locale, row.payload?.locale),
    timeZone: user.timezone,
  });

  if (message === null) {
    return cancel(NOTIFICATION_CANCEL_REASON.UNSUPPORTED);
  }

  return send(channel, row, { message, recipient });
}

// One for each worker process: the drain holds the rows that were sent and not recorded yet.
export function createNotificationDrain() {
  return createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter, processRow });
}
