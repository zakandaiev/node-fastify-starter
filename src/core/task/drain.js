import { runPictureTask } from '#core/auth/picture.js';
import { runRevocationTask } from '#core/auth/revocation.js';
import { createOutboxDrain } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { isFunction, isObject } from '#utils/type.js';

const TASK_TYPES = Object.freeze(Object.values(TASK_TYPE));

// The core imports no module: a module adds its map to APP_TASK_HANDLERS of src/modules/handlers.js.
export const TASK_HANDLERS = Object.freeze({
  [TASK_TYPE.USER_PROVIDER_PICTURE]: runPictureTask,
  [TASK_TYPE.PROVIDER_TOKEN_REVOKE]: runRevocationTask,
});

function isHandlerMap(handlers) {
  return isObject(handlers)
    && Object.entries(handlers).every(([type, handler]) => TASK_TYPES.includes(type) && isFunction(handler));
}

export function assertTaskHandlers(handlers, signature) {
  if (!isHandlerMap(handlers) || Object.keys(handlers).length !== TASK_TYPES.length) {
    throw new TypeError(`${signature} requires taskHandlers: a function for each type of TASK_TYPE (${TASK_TYPES.join(', ')}) and for no other`);
  }

  return true;
}

// The map is copied as it is checked: a change made to it later reaches neither the claim nor the handler of a row.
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
