import { runPictureTask } from '#core/auth/picture.js';
import { createOutboxDrain } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { TASK_TYPE } from '#enums/task-type.js';

// A handler takes the payload and the row of its task and resolves with an outcome of OUTBOX_OUTCOME; it throws for a
// failure that a later attempt may get past. Another type is one more record here.
export const TASK_HANDLERS = Object.freeze({
  [TASK_TYPE.USER_PROVIDER_PICTURE]: runPictureTask,
});

// The drain claims the types of TASK_HANDLERS alone: every row it gives has its handler.
function processTask(row) {
  return TASK_HANDLERS[row.type](row.payload, row);
}

function readFilter() {
  return { types: Object.keys(TASK_HANDLERS) };
}

// One for each worker process: it holds the tasks that were done and not recorded yet.
export function createTaskDrain() {
  return createOutboxDrain(OUTBOX_QUEUE.TASKS, { readFilter, processRow: processTask });
}
