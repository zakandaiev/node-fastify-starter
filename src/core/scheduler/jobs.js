import { sendAlertCanary } from '#core/alert/canary.js';
import { findEnabledChannels } from '#core/alert/channels/index.js';
import { deleteEndedSessions } from '#core/auth/session.js';
import { deleteExpiredSignInCodes } from '#core/auth/sign-in-code.js';
import { deleteEndedPushSubscriptions } from '#core/notification/push-subscription.js';
import { checkStuckOutbox, deleteFinishedRows } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { deleteOldRuns } from '#core/scheduler/runs.js';
import { removeOrphanFiles } from '#core/storage/cleanup.js';
import { deleteOldVerificationCodes } from '#core/verification/index.js';
import { JOB } from '#enums/job.js';
import { runBatches } from '#utils/async.js';

const ROW_CLEANUP_SETTINGS = Object.freeze(['batchSize', 'maxBatches', 'keepFor']);
const FILE_CLEANUP_SETTINGS = Object.freeze(['batchSize', 'maxBatches', 'minAge']);

// A cleanup of rows that end with a row of another table, as a device ends with its session: none is kept past its end.
const ENDED_ROW_CLEANUP_SETTINGS = Object.freeze(['batchSize', 'maxBatches']);

const CANARY_OFF_REASON = 'no alert channel has its settings (APP_ALERT_*)';

async function checkStuckOutboxes() {
  const findings = await Promise.all(Object.values(OUTBOX_QUEUE).map((queue) => checkStuckOutbox(queue)));

  return { count: findings.filter((finding) => finding !== null).length };
}

function toRowCleanup(deleteRows, requires = ROW_CLEANUP_SETTINGS) {
  function run({ settings, signal }) {
    const { batchSize, maxBatches, keepFor } = settings;

    return runBatches(({ limit }) => deleteRows({ keepFor, limit }), { batchSize, maxBatches, signal });
  }

  return Object.freeze({ run, requires });
}

function deleteFinishedNotifications(options) {
  return deleteFinishedRows(OUTBOX_QUEUE.NOTIFICATIONS, options);
}

function deleteFinishedTasks(options) {
  return deleteFinishedRows(OUTBOX_QUEUE.TASKS, options);
}

function hasAlertChannel(config) {
  return findEnabledChannels(config.alert).length > 0;
}

export const JOB_HANDLERS = Object.freeze({
  [JOB.OUTBOX_STUCK_CHECK]: Object.freeze({ run: checkStuckOutboxes }),
  [JOB.SESSION_CLEANUP]: toRowCleanup(deleteEndedSessions),
  [JOB.NOTIFICATION_CLEANUP]: toRowCleanup(deleteFinishedNotifications),
  [JOB.TASK_CLEANUP]: toRowCleanup(deleteFinishedTasks),
  [JOB.STORAGE_CLEANUP]: Object.freeze({ run: removeOrphanFiles, requires: FILE_CLEANUP_SETTINGS, isResumable: true }),
  [JOB.JOB_RUN_CLEANUP]: toRowCleanup(deleteOldRuns),
  [JOB.VERIFICATION_CODE_CLEANUP]: toRowCleanup(deleteOldVerificationCodes),
  [JOB.SIGN_IN_CODE_CLEANUP]: toRowCleanup(deleteExpiredSignInCodes),
  [JOB.PUSH_SUBSCRIPTION_CLEANUP]: toRowCleanup(deleteEndedPushSubscriptions, ENDED_ROW_CLEANUP_SETTINGS),
  [JOB.ALERT_CANARY]: Object.freeze({ run: sendAlertCanary, isEnabled: hasAlertChannel, offReason: CANARY_OFF_REASON }),
});
