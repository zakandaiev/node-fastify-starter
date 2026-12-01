import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { UNIQUE_INDEX } from '#enums/unique-index.js';

// The names of a table, its indexes and its columns go into the statements of the outbox as they stand here: no value
// a caller gives ever names one.
export const OUTBOX_QUEUE = Object.freeze({
  NOTIFICATIONS: Object.freeze({
    label: 'Notification',
    table: TABLE.NOTIFICATIONS,
    readyIndex: 'idx_notifications_ready',
    dedupIndex: UNIQUE_INDEX.NOTIFICATIONS_DEDUP_KEY,
    successStatus: OUTBOX_STATUS.SENT,
    successAtColumn: 'sent_at',
    hasChannel: true,
    hasUser: true,
    hasDelivery: true,
  }),
  TASKS: Object.freeze({
    label: 'Task',
    table: TABLE.TASKS,
    readyIndex: 'idx_tasks_ready',
    dedupIndex: UNIQUE_INDEX.TASKS_DEDUP_KEY,
    successStatus: OUTBOX_STATUS.DONE,
    successAtColumn: 'done_at',
    hasChannel: false,
    hasUser: true,
    hasDelivery: false,
  }),
});

const QUEUES = Object.freeze(Object.values(OUTBOX_QUEUE));

// By identity: a copy of a descriptor, or an object shaped like one, would put names of its own into the statements.
export function assertOutboxQueue(queue, signature) {
  if (!QUEUES.includes(queue)) {
    throw new TypeError(`${signature} requires a queue of OUTBOX_QUEUE`);
  }

  return queue;
}
