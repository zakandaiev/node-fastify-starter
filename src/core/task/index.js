import { getDb } from '#core/db/index.js';
import { afterCommit, isInTransaction } from '#core/db/transaction.js';
import { insertOutboxRow, wakeWorkers } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { assertUuid } from '#utils/id.js';
import { isNonEmptyString } from '#utils/type.js';

const TASK_TYPES = Object.freeze(Object.values(TASK_TYPE));

const UNENDED_STATUSES = Object.freeze([OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING]);

// By the index of the user, named: a plan that reads past the tasks of others locks each of them for a moment, and a
// claim beside it skips them. The secret goes with the final status, as completeRow() erases it.
const CANCEL_SQL = `
  UPDATE ${OUTBOX_QUEUE.TASKS.table} FORCE INDEX (idx_tasks_user)
  SET status = :cancelled, claim_token = NULL, next_attempt_at = CURRENT_TIMESTAMP(3),
    payload = JSON_REMOVE(payload, '$.secret'), last_error = :reason
  WHERE user_id = :userId AND type = :type AND status IN (:statuses)
`;

const LOCK_SQL = `SELECT status, claim_token FROM ${OUTBOX_QUEUE.TASKS.table} WHERE id = :id FOR UPDATE`;

function assertType(type, signature) {
  if (!TASK_TYPES.includes(type)) {
    throw new TypeError(`${signature} requires type to be one of ${TASK_TYPES.join(', ')}`);
  }
}

export async function enqueueTask({
  type,
  userId = null,
  payload = {},
  dedupKey = null,
} = {}) {
  assertType(type, 'enqueueTask({ type, userId, payload, dedupKey })');

  const id = await insertOutboxRow(OUTBOX_QUEUE.TASKS, {
    userId,
    type,
    payload,
    dedupKey,
  });

  if (id !== null) {
    await afterCommit(() => wakeWorkers(OUTBOX_QUEUE.TASKS));
  }

  return id;
}

// Under the lock of their user: a task takes that lock before it writes, and finds itself cancelled.
export async function cancelUserTasks({ userId, type, reason } = {}) {
  const signature = 'cancelUserTasks({ userId, type, reason })';

  assertUuid(userId, signature, 'a user');
  assertType(type, signature);

  if (!isNonEmptyString(reason)) {
    throw new TypeError(`${signature} requires reason, the text the tasks keep as their last error`);
  }

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(), with the change that leaves the tasks nothing to do`);
  }

  const { affectedRows } = await getDb().query(CANCEL_SQL, {
    cancelled: OUTBOX_STATUS.CANCELLED,
    reason,
    userId,
    type,
    statuses: UNENDED_STATUSES,
  });

  return affectedRows;
}

// After the lock of the user, which a cancel takes too. The row stays locked until the commit, so the claim cannot change
// between this read and the write.
export async function isTaskClaimed(task) {
  const signature = 'isTaskClaimed(task)';

  assertUuid(task?.id, signature, 'a task');
  assertUuid(task?.claimToken, signature, 'the claim of a task');

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(): the lock lasts as long as the transaction`);
  }

  const { rows: [row = null] } = await getDb().query(LOCK_SQL, { id: task.id });

  return row?.status === OUTBOX_STATUS.PROCESSING && row.claim_token === task.claimToken;
}
