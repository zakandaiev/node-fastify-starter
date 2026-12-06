import { runPictureTask } from '#core/auth/picture.js';
import { runRevocationTask } from '#core/auth/revocation.js';
import { createOutboxDrain } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { isFunction, isObject } from '#utils/type.js';

const TASK_TYPES = Object.freeze(Object.values(TASK_TYPE));

// A handler takes the payload and the row of its task and resolves with an outcome of OUTBOX_OUTCOME; it throws for a
// failure that a later attempt may get past. A type of the core is one more record here; the core imports no module, so
// a module gives a map of its own for src/worker.js to merge with this one.
export const TASK_HANDLERS = Object.freeze({
  [TASK_TYPE.USER_PROVIDER_PICTURE]: runPictureTask,
  [TASK_TYPE.PROVIDER_TOKEN_REVOKE]: runRevocationTask,
});

function isHandlerMap(handlers) {
  return isObject(handlers)
    && Object.entries(handlers).every(([type, handler]) => TASK_TYPES.includes(type) && isFunction(handler));
}

// The worker holds a handler for every type: a row of a type no worker claims waits until the watch of stuck rows
// reports it.
export function assertTaskHandlers(handlers, signature) {
  if (!isHandlerMap(handlers) || Object.keys(handlers).length !== TASK_TYPES.length) {
    throw new TypeError(`${signature} requires taskHandlers: a function for each type of TASK_TYPE (${TASK_TYPES.join(', ')}) and for no other`);
  }

  return true;
}

// One for each worker process: it holds the tasks that were done and not recorded yet. It claims the types of its
// handlers alone, so every row it gives has its handler; a test drains the map of one module. The map is copied as it
// is checked: a change made to it later reaches neither the claim nor the handler of a row.
export function createTaskDrain({ handlers = TASK_HANDLERS } = {}) {
  if (!isHandlerMap(handlers)) {
    throw new TypeError('createTaskDrain({ handlers }) requires handlers: a function for types of TASK_TYPE, by type');
  }

  const byType = Object.freeze({ ...handlers });
  const types = Object.freeze(Object.keys(byType));

  return createOutboxDrain(OUTBOX_QUEUE.TASKS, {
    readFilter: () => ({ types }),
    processRow: (row) => byType[row.type](row.payload, row),
  });
}
