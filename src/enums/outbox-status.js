// A notification succeeds as sent and a task as done: the check of the status of each table takes its own, not the other.
export const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  SENT: 'sent',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});
