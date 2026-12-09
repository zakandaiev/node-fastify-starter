import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import { TASK_HANDLERS } from '#core/task/drain.js';

// A job of JOB or a type of TASK_TYPE that a module adds has its handler here, beside those of the core: src/worker.js
// and npm run job run these maps alone.
export const APP_JOB_HANDLERS = Object.freeze({
  ...JOB_HANDLERS,
});

export const APP_TASK_HANDLERS = Object.freeze({
  ...TASK_HANDLERS,
});
