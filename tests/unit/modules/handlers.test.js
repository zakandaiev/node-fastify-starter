import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import { assertTaskHandlers, TASK_HANDLERS } from '#core/task/drain.js';
import { JOB } from '#enums/job.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { APP_JOB_HANDLERS, APP_TASK_HANDLERS } from '#modules/handlers.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const WORKER_SIGNATURE = 'assertWorkerConfig(config, { taskHandlers })';

function assertCoreKept(handlers, coreHandlers) {
  Object.entries(coreHandlers).forEach(([name, handler]) => assert.equal(handlers[name], handler, name));
}

describe('APP_JOB_HANDLERS', () => {
  test('has a handler with run for every job of JOB and for no other, frozen, each handler of the core as it is', () => {
    assert.ok(isDeepFrozen(APP_JOB_HANDLERS));
    assert.deepEqual(Object.keys(APP_JOB_HANDLERS).toSorted(), Object.values(JOB).toSorted());
    Object.entries(APP_JOB_HANDLERS).forEach(([name, handler]) => assert.equal(typeof handler.run, 'function', name));
    assertCoreKept(APP_JOB_HANDLERS, JOB_HANDLERS);
  });
});

describe('APP_TASK_HANDLERS', () => {
  test('has a function for each type of TASK_TYPE and for no other, as the worker requires, frozen, each handler of the core as it is', () => {
    assert.ok(Object.isFrozen(APP_TASK_HANDLERS));
    assert.deepEqual(Object.keys(APP_TASK_HANDLERS).toSorted(), Object.values(TASK_TYPE).toSorted());
    assert.equal(assertTaskHandlers(APP_TASK_HANDLERS, WORKER_SIGNATURE), true);
    assertCoreKept(APP_TASK_HANDLERS, TASK_HANDLERS);
  });
});
