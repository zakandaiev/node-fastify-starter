import { alert } from '#core/alert/index.js';
import { getContext } from '#core/context/index.js';
import { getDb } from '#core/db/index.js';
import { isProviderMessageId } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { isUuid } from '#utils/id.js';
import { isBoolean, isNonEmptyString } from '#utils/type.js';

const KEY_SEPARATOR = ':';
const REPORT_KEY = 'notification-report';

const SIGNATURE = 'applyDeliveryReport({ provider, channel, notificationId, providerMessageId, isDelivered, reason, isAppFailure })';

// The first final report of the message the row sent wins, whatever the status of the row: a report may come before the
// drain records the send, and then names the message itself; a report of another message, an earlier attempt's or
// another provider's, changes nothing. One autocommit statement by the primary key: it locks one row and waits for nothing
// else.
function toReportSql(column) {
  return `
    UPDATE notifications FORCE INDEX (PRIMARY)
    SET ${column} = CURRENT_TIMESTAMP(3), provider = COALESCE(provider, :provider),
      provider_message_id = COALESCE(provider_message_id, :providerMessageId)
    WHERE id = :id AND channel = :channel AND delivered_at IS NULL AND undelivered_at IS NULL
      AND (provider IS NULL OR provider = :provider)
      AND (provider_message_id IS NULL OR :providerMessageId IS NULL OR provider_message_id = :providerMessageId)
  `;
}

const REPORT_SQL = Object.freeze({
  delivered: toReportSql('delivered_at'),
  undelivered: toReportSql('undelivered_at'),
});

const APPLIED_MESSAGE = 'Delivery report applied';
const IGNORED_MESSAGE = 'Delivery report ignored: no row of it waits for one';
const APP_FAILURE_MESSAGE = 'The provider could not deliver a message for a reason of the app: its settings or its texts need a person';

function assertReport({
  provider,
  channel,
  notificationId,
  providerMessageId,
  isDelivered,
  reason,
  isAppFailure,
}) {
  const isValid = isNonEmptyString(provider)
    && isNonEmptyString(channel)
    && isUuid(notificationId)
    && isProviderMessageId(providerMessageId)
    && isBoolean(isDelivered)
    && (reason === null || isNonEmptyString(reason))
    && isBoolean(isAppFailure);

  if (!isValid) {
    throw new TypeError(`${SIGNATURE} requires the provider and channel, the UUID of the row, the id of the message or null, whether it was delivered, a reason or null, and whether the failure is the app's`);
  }
}

function alertAppFailure(report) {
  return alert({
    title: 'Notification provider reported a failure of the app',
    dedupeKey: [REPORT_KEY, report.provider, report.reason].join(KEY_SEPARATOR),
    throttleClass: THROTTLE_CLASS.WARNING,
    isDetached: true,
    error: {
      message: APP_FAILURE_MESSAGE,
      table: OUTBOX_QUEUE.NOTIFICATIONS.table,
      id: report.notificationId,
      channel: report.channel,
      provider: report.provider,
      reason: report.reason,
    },
  });
}

// What a provider tells of a message after it took it: reached the recipient, or never will. Nothing of notifications is
// cached, so the write bumps no version. The log names the row and the provider, never the recipient; the alert of a
// failure of the app does not hold the answer the provider waits for.
export async function applyDeliveryReport(report = {}) {
  const { providerMessageId = null } = report;

  assertReport({ ...report, providerMessageId });

  const {
    provider,
    channel,
    notificationId,
    isDelivered,
    reason,
  } = report;
  const sql = isDelivered
    ? REPORT_SQL.delivered
    : REPORT_SQL.undelivered;
  const { affectedRows } = await getDb().query(sql, {
    id: notificationId,
    channel,
    provider,
    providerMessageId,
  });
  const isApplied = affectedRows > 0;

  getContext().log.info({
    report: {
      provider,
      notificationId,
      providerMessageId,
      isDelivered,
      reason,
    },
  }, isApplied ? APPLIED_MESSAGE : IGNORED_MESSAGE);

  if (isApplied && report.isAppFailure) {
    await alertAppFailure(report);
  }

  return isApplied;
}
