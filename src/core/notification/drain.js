import { alert } from '#core/alert/index.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { getContext } from '#core/context/index.js';
import { getDb } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { readRowAddress } from '#core/notification/address.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { findNotificationChannel, listSendingChannels } from '#core/notification/channels/index.js';
import { notify } from '#core/notification/index.js';
import { resolveLocale } from '#core/notification/locale.js';
import { renderNotification } from '#core/notification/render.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { createOutboxDrain, OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { USER_STATUS } from '#enums/user-status.js';
import { rowToCamel } from '#utils/case.js';
import { isPast } from '#utils/date.js';
import { isFunction } from '#utils/type.js';

// Why a row was cancelled, as its last_error keeps it; a refusal of the recipient keeps the reason of its channel.
export const NOTIFICATION_CANCEL_REASON = Object.freeze({
  USER_GONE: 'user-gone',
  USER_BLOCKED: 'user-blocked',
  NO_RECIPIENT: 'no-recipient',
  UNSUPPORTED: 'unsupported',
  EXPIRED: 'expired',
});

// As the user is at the moment of the send, not as notify() found them: blocked or unconfirmed meanwhile, they get nothing.
const USER_SQL = 'SELECT status, email, email_verified_at, email_undeliverable_at, locale, timezone FROM users WHERE id = :id';

// A payload that names its end, such as that of a code, is of no use later: a row retried past it is cancelled, not sent.
const EXPIRES_AT_FIELD = 'expiresAt';

const MARK_FAILED_MESSAGE = 'The undeliverable mark of a contact could not be written: the next send writes it';
const UNDELIVERABLE_KEY_PREFIX = 'undeliverable:';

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

// The outcome is the send's whatever happens here: a throw would make a refusal a retry and a delivery a second one.
async function writeMarkQuietly(write, userId) {
  try {
    return await write();
  } catch (err) {
    getContext().log.error({ err, userId }, MARK_FAILED_MESSAGE);

    return false;
  }
}

// A new mark and its notice in the inbox commit together: a notice that failed is written by the next refusal, which
// still finds no mark.
function markRefused(channel, marked, row) {
  if (!isFunction(channel.markRefused)) {
    return false;
  }

  return withTransaction(async () => {
    const isMarked = await channel.markRefused(marked);

    if (isMarked && channel.undeliverableType !== undefined) {
      await notify({
        to: { userId: marked.userId },
        type: channel.undeliverableType,
        payload: { [channel.contact]: marked.recipient },
        channels: [NOTIFICATION_CHANNEL.WEB],
        dedupKey: `${UNDELIVERABLE_KEY_PREFIX}${row.id}`,
      });
    }

    return isMarked;
  }, SESSION_TRANSACTION);
}

function markDelivered(channel, marked) {
  return isFunction(channel.markDelivered)
    ? channel.markDelivered(marked)
    : false;
}

async function send(channel, row, { message, recipient, user }) {
  const marked = { userId: row.userId, user, recipient };

  try {
    await channel.send(message, recipient);
  } catch (error) {
    const outcome = await readFailure(channel, row, error);

    if (outcome.status === OUTBOX_OUTCOME.CANCELLED) {
      await writeMarkQuietly(() => markRefused(channel, marked, row), row.userId);
    }

    return outcome;
  }

  await writeMarkQuietly(() => markDelivered(channel, marked), row.userId);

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

  if (isPast(row.payload?.[EXPIRES_AT_FIELD])) {
    return cancel(NOTIFICATION_CANCEL_REASON.EXPIRED);
  }

  const channel = findNotificationChannel(row.channel);
  const recipient = channel.readRecipient(user, readRowAddress(row.payload));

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

  return send(channel, row, { message, recipient, user });
}

// One for each worker process: the drain holds the rows that were sent and not recorded yet.
export function createNotificationDrain() {
  return createOutboxDrain(OUTBOX_QUEUE.NOTIFICATIONS, { readFilter, processRow });
}
