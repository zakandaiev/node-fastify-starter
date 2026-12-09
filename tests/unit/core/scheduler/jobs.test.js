import { MODE } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { sendAlertCanary } from '#core/alert/canary.js';
import { assertScheduleConfig } from '#core/scheduler/index.js';
import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import { removeOrphanFiles } from '#core/storage/cleanup.js';
import { JOB } from '#enums/job.js';
import { APP_JOB_HANDLERS } from '#modules/handlers.js';
import { TELEGRAM_TEST_ENV } from '#root/tests/helper/alert.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ROW_CLEANUP_SETTINGS = ['batchSize', 'maxBatches', 'keepFor'];
const FILE_CLEANUP_SETTINGS = ['batchSize', 'maxBatches', 'minAge'];
const ENDED_ROW_CLEANUP_SETTINGS = ['batchSize', 'maxBatches'];
const ROW_CLEANUPS = Object.freeze([
  JOB.SESSION_CLEANUP,
  JOB.NOTIFICATION_CLEANUP,
  JOB.TASK_CLEANUP,
  JOB.JOB_RUN_CLEANUP,
  JOB.VERIFICATION_CODE_CLEANUP,
  JOB.SIGN_IN_CODE_CLEANUP,
  JOB.PUSH_SUBSCRIPTION_CLEANUP,
]);

const CODES_KEEP_FOR_MESSAGE = 'deleteOldVerificationCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer';
const SIGN_IN_CODES_KEEP_FOR_MESSAGE = 'deleteExpiredSignInCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer';

const CANARY_OFF_REASON = 'no alert channel has its settings (APP_ALERT_*)';
const SLOT = new Date('2026-11-30T03:10:00.000Z');

const { jobs: JOBS } = createTestConfig().schedule;

function runCleanup(name, { settings = JOBS[name], signal = AbortSignal.abort() } = {}) {
  return JOB_HANDLERS[name].run({
    settings,
    slot: SLOT,
    signal,
    cursor: null,
  });
}

describe('JOB_HANDLERS', () => {
  test('has a handler for each job of the core, named and ordered as in JOB, frozen', () => {
    assert.deepEqual(Object.keys(JOB_HANDLERS), [
      JOB.OUTBOX_STUCK_CHECK,
      JOB.SESSION_CLEANUP,
      JOB.NOTIFICATION_CLEANUP,
      JOB.TASK_CLEANUP,
      JOB.STORAGE_CLEANUP,
      JOB.JOB_RUN_CLEANUP,
      JOB.VERIFICATION_CODE_CLEANUP,
      JOB.SIGN_IN_CODE_CLEANUP,
      JOB.PUSH_SUBSCRIPTION_CLEANUP,
      JOB.ALERT_CANARY,
    ]);
    assert.partialDeepStrictEqual(Object.values(JOB), Object.keys(JOB_HANDLERS));
    assert.ok(isDeepFrozen(JOB_HANDLERS));
    Object.entries(JOB_HANDLERS).forEach(([name, handler]) => assert.equal(typeof handler.run, 'function', name));
  });

  test('requires the batches and the age of what each cleanup removes, the batches alone of the devices that end with their sessions, and nothing of the stuck check and the canary', () => {
    const requires = Object.fromEntries(Object.entries(JOB_HANDLERS).map(([name, handler]) => [name, handler.requires ?? null]));

    assert.deepEqual(requires, {
      [JOB.OUTBOX_STUCK_CHECK]: null,
      [JOB.SESSION_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.NOTIFICATION_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.TASK_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.STORAGE_CLEANUP]: FILE_CLEANUP_SETTINGS,
      [JOB.JOB_RUN_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.VERIFICATION_CODE_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.SIGN_IN_CODE_CLEANUP]: ROW_CLEANUP_SETTINGS,
      [JOB.PUSH_SUBSCRIPTION_CLEANUP]: ENDED_ROW_CLEANUP_SETTINGS,
      [JOB.ALERT_CANARY]: null,
    });
  });

  test('keeps the canary off while no alert channel has its settings, and gives the reason; no other job has a switch', () => {
    const canary = JOB_HANDLERS[JOB.ALERT_CANARY];
    const switched = Object.keys(JOB_HANDLERS).filter((name) => Object.hasOwn(JOB_HANDLERS[name], 'isEnabled'));

    assert.equal(canary.isEnabled(createTestConfig()), false);
    assert.equal(canary.isEnabled(createTestConfig({ env: TELEGRAM_TEST_ENV })), true);
    assert.equal(canary.offReason, CANARY_OFF_REASON);
    assert.deepEqual(switched, [JOB.ALERT_CANARY]);
  });

  test('resumes the storage cleanup only: it walks the store over several runs, and every other job starts over each run', () => {
    const resumable = Object.keys(JOB_HANDLERS).filter((name) => JOB_HANDLERS[name].isResumable === true);

    assert.deepEqual(resumable, [JOB.STORAGE_CLEANUP]);
  });

  test('runs the storage cleanup and the canary as their domains give them', () => {
    assert.equal(JOB_HANDLERS[JOB.STORAGE_CLEANUP].run, removeOrphanFiles);
    assert.equal(JOB_HANDLERS[JOB.ALERT_CANARY].run, sendAlertCanary);
  });

  test('stops a cleanup of rows before its first batch once its signal is aborted: nothing reaches the database', async () => {
    const results = await Promise.all(ROW_CLEANUPS.map((name) => runCleanup(name)));

    assert.deepEqual(results, ROW_CLEANUPS.map(() => ({ count: 0, batches: 0, isCapped: true })));
  });

  test('hands the batches of its settings to runBatches(): one nobody can read is refused before a batch goes', async () => {
    await Promise.all(ROW_CLEANUPS.map((name) => assert.rejects(
      runCleanup(name, { settings: { ...JOBS[name], batchSize: 0 } }),
      { name: 'TypeError', message: 'runBatches(runBatch, options) requires batchSize and maxBatches to be positive integers' },
      name,
    )));
  });

  test('deletes the codes by deleteOldVerificationCodes() with keepFor of its settings: one it cannot read is refused there, before a statement goes', async () => {
    const name = JOB.VERIFICATION_CODE_CLEANUP;
    const { signal } = new AbortController();

    await Promise.all(['1 day', '0s', undefined].map((keepFor) => assert.rejects(
      runCleanup(name, { settings: { ...JOBS[name], keepFor }, signal }),
      { name: 'TypeError', message: CODES_KEEP_FOR_MESSAGE },
      String(keepFor),
    )));
  });

  test('deletes the sign-in codes by deleteExpiredSignInCodes() with keepFor of its settings: one it cannot read is refused there, before a statement goes', async () => {
    const name = JOB.SIGN_IN_CODE_CLEANUP;
    const { signal } = new AbortController();

    await Promise.all(['1 day', '0s', undefined].map((keepFor) => assert.rejects(
      runCleanup(name, { settings: { ...JOBS[name], keepFor }, signal }),
      { name: 'TypeError', message: SIGN_IN_CODES_KEEP_FOR_MESSAGE },
      String(keepFor),
    )));
  });

  test('passes the check the entrypoints make of the config of the app with the handlers of the app, in every mode', () => {
    Object.values(MODE).forEach((mode) => {
      assert.equal(assertScheduleConfig(createConfig(createTestEnv({ APP_MODE: mode })), { handlers: APP_JOB_HANDLERS }), true, mode);
    });
  });
});
