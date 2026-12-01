import { alert } from '#core/alert/index.js';
import { readErrorCause } from '#core/alert/message.js';
import { getContext } from '#core/context/index.js';
import {
  alertFailedRow,
  claimRows,
  completeRow,
  readBackoffDelay,
  readCancelReason,
  recoverRows,
  releaseRows,
  retryRow,
} from '#core/outbox/index.js';
import { assertOutboxQueue } from '#core/outbox/queue.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { assertSignal, mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { isFunction, isNumber, isObject } from '#utils/type.js';

// What processRow(row) resolves with: the work done, the row cancelled for a reason, or a temporary failure to retry.
// A retry may carry its cause, the text its alert at the last attempt is deduped by, when its error names the row; a
// success of a queue that keeps it may carry its delivery, { provider, providerMessageId }.
export const OUTBOX_OUTCOME = Object.freeze({
  SUCCESS: 'success',
  CANCELLED: 'cancelled',
  RETRY: 'retry',
});

const OUTCOMES = Object.freeze(Object.values(OUTBOX_OUTCOME));

// The rows of a claim are taken up until this share of its lease has passed: the row taken up last has the rest of the
// lease to end in, so no worker takes it back meanwhile.
const LEASE_SHARE = 0.5;

const KEY_SEPARATOR = ':';
const UNRECORDED_KEY = 'outbox-unrecorded';
const DRAIN_KEY = 'outbox-drain';

const UNKNOWN_OUTCOME_MESSAGE = 'processRow(row) resolved with no outcome of OUTBOX_OUTCOME';
const UNRECORDED_MESSAGE = 'An outbox row was done and its outcome could not be recorded: the next drain records it';
const FLUSH_FAILED_MESSAGE = 'An outbox row that was done is still not recorded: the next drain tries again';
const RECORD_FAILED_MESSAGE = 'The outcome of an outbox row could not be recorded: the row goes back once its lease ends';
const DRAIN_FAILED_MESSAGE = 'The outbox could not be drained: the next wake or poll tries again';

function logRowError(run, err, row, message) {
  run.log.error({ err, outbox: { table: run.queue.table, id: row.id } }, message);

  return true;
}

// A claim lost meanwhile drops the row as well: the attempt that holds it now records an outcome of its own.
async function flushRow(state, run, row) {
  try {
    await completeRow(state.queue, row, { status: state.queue.successStatus, delivery: row.delivery });
    state.unrecorded.delete(row.id);
  } catch (err) {
    logRowError(run, err, row, FLUSH_FAILED_MESSAGE);
  }

  return true;
}

function flushUnrecorded(state, run) {
  return mapSeries([...state.unrecorded.values()], (row) => flushRow(state, run, row));
}

async function readOutcome(processRow, row) {
  const cancelReason = readCancelReason(row);

  if (cancelReason !== null) {
    return { status: OUTBOX_OUTCOME.CANCELLED, reason: cancelReason };
  }

  try {
    const outcome = await processRow(row);

    if (!isObject(outcome) || !OUTCOMES.includes(outcome.status)) {
      throw new TypeError(UNKNOWN_OUTCOME_MESSAGE);
    }

    return outcome;
  } catch (error) {
    return { status: OUTBOX_OUTCOME.RETRY, error };
  }
}

// The work is done and must not be done again: the row stays claimed, held here, and the next drain records it before
// it claims anything. Its lease is the time that leaves: another worker may take it back after that.
async function recordSuccess(state, run, row, delivery = null) {
  const { queue } = state;

  try {
    await completeRow(queue, row, { status: queue.successStatus, delivery });

    return true;
  } catch (err) {
    state.unrecorded.set(row.id, { id: row.id, claimToken: row.claimToken, delivery });
    logRowError(run, err, row, UNRECORDED_MESSAGE);
    await alert({
      title: `${queue.label} was done but not recorded`,
      dedupeKey: [UNRECORDED_KEY, queue.table].join(KEY_SEPARATOR),
      error: {
        message: UNRECORDED_MESSAGE,
        table: queue.table,
        id: row.id,
        cause: err,
      },
    });

    return false;
  }
}

async function recordFailure(state, run, row, { error, cause }) {
  const { queue } = state;

  if (row.attempts < run.worker.maxAttempts) {
    await retryRow(queue, row, { error, delayMs: readBackoffDelay(row.attempts) });

    return true;
  }

  if (await completeRow(queue, row, { status: OUTBOX_STATUS.FAILED, error })) {
    await alertFailedRow(queue, row, error, cause);
  }

  return true;
}

async function recordOutcome(state, run, row, outcome) {
  if (outcome.status === OUTBOX_OUTCOME.SUCCESS) {
    return recordSuccess(state, run, row, outcome.delivery);
  }

  if (outcome.status === OUTBOX_OUTCOME.CANCELLED) {
    await completeRow(state.queue, row, { status: OUTBOX_STATUS.CANCELLED, error: outcome.reason ?? null });

    return true;
  }

  return recordFailure(state, run, row, outcome);
}

// False when the outcome is not written: the database is failing, and the rest of the claim is not taken up.
async function processOne(state, run, row) {
  const outcome = await readOutcome(state.processRow, row);

  try {
    return await recordOutcome(state, run, row, outcome);
  } catch (err) {
    logRowError(run, err, row, RECORD_FAILED_MESSAGE);

    return false;
  }
}

// What the row a claim takes up last has left of its lease, at least: a step of its work that may wait longer would
// outlive the lease, and another worker would do the row again.
export function readLastRowLeaseMs(leaseMs) {
  if (!isNumber(leaseMs) || leaseMs <= 0) {
    throw new TypeError('readLastRowLeaseMs(leaseMs) requires the lease in milliseconds, above zero');
  }

  return Math.floor(leaseMs * (1 - LEASE_SHARE));
}

function isTimeToStop(run, claim) {
  return run.signal?.aborted === true || performance.now() - claim.startedAt >= run.leaseMs * LEASE_SHARE;
}

async function releaseFrom(state, run, claim, index) {
  const ids = claim.rows.slice(index).map((row) => row.id);

  run.counts.releasedCount += await releaseRows(state.queue, { ids, token: claim.token });

  return true;
}

async function processFrom(state, run, claim, index) {
  if (index === claim.rows.length) {
    return true;
  }

  if (isTimeToStop(run, claim)) {
    await releaseFrom(state, run, claim, index);

    return false;
  }

  run.counts.processedCount += 1;

  if (!(await processOne(state, run, claim.rows[index]))) {
    await releaseFrom(state, run, claim, index + 1);

    return false;
  }

  return processFrom(state, run, claim, index + 1);
}

// One claim for each drain, and whether it came back full: the worker then drains again, after the other queue, so
// neither waits while one has a backlog. The clock of the claim starts before it is asked for: the lease runs from a
// moment of the database inside it.
async function drainClaim(state, run) {
  if (run.signal?.aborted) {
    return false;
  }

  const startedAt = performance.now();
  const { token, rows } = await claimRows(state.queue, { filter: run.filter, limit: run.worker.batchSize });
  const isDone = await processFrom(state, run, { token, rows, startedAt }, 0);

  return isDone && rows.length === run.worker.batchSize;
}

async function reportDrainFailure(run, error) {
  const { queue } = run;

  run.log.error({ err: error, outbox: { table: queue.table } }, DRAIN_FAILED_MESSAGE);
  await alert({
    title: `${queue.label} outbox cannot be drained`,
    dedupeKey: [DRAIN_KEY, queue.table, readErrorCause(error)].join(KEY_SEPARATOR),
    error,
  });

  return false;
}

async function recoverAndClaim(state, run) {
  try {
    const filter = await state.readFilter();

    run.counts.recoveredCount = await recoverRows(state.queue, { filter, limit: run.worker.batchSize });

    return await drainClaim(state, { ...run, filter });
  } catch (error) {
    return reportDrainFailure(run, error);
  }
}

// The rows done and not recorded go first, also on a stop: they are what a second attempt would do again.
async function drain(state, { signal } = {}) {
  assertSignal(signal, 'drain({ signal })');

  const { config, log } = getContext();
  const run = {
    queue: state.queue,
    signal,
    log,
    worker: config.worker,
    leaseMs: convertStringToMs(config.worker.lease),
    counts: { recoveredCount: 0, processedCount: 0, releasedCount: 0 },
  };

  await flushUnrecorded(state, run);

  const isFull = signal?.aborted
    ? false
    : await recoverAndClaim(state, run);

  return { ...run.counts, unrecordedCount: state.unrecorded.size, isFull };
}

// One drain for each queue in a worker process: it holds the rows that were done and not recorded yet. readFilter()
// gives only what this process knows: in a rolling deploy a row of a newer type waits for a worker that knows it.
export function createOutboxDrain(queue, { readFilter, processRow } = {}) {
  const signature = 'createOutboxDrain(queue, { readFilter, processRow })';

  assertOutboxQueue(queue, signature);

  if (!isFunction(readFilter) || !isFunction(processRow)) {
    throw new TypeError(`${signature} requires readFilter and processRow to be functions`);
  }

  const state = {
    queue,
    readFilter,
    processRow,
    unrecorded: new Map(),
  };

  return Object.freeze({ drain: drain.bind(null, state) });
}
