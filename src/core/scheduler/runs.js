import { toErrorText } from '#core/alert/message.js';
import { getContext } from '#core/context/index.js';
import { deleteByIds, getDb } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { findUniqueViolation } from '#core/error/classify.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { TABLE } from '#enums/table.js';
import { UNIQUE_INDEX } from '#enums/unique-index.js';
import { rowToCamel } from '#utils/case.js';
import {
  convertMsToMicroseconds,
  convertStringToMicroseconds,
  convertStringToMs,
  isPositiveDuration,
} from '#utils/date.js';
import { isUuid, uuidv7 } from '#utils/id.js';
import { toJsonTree } from '#utils/serialize.js';
import {
  isArray,
  isNumber,
  isObject,
  isPositiveInteger,
} from '#utils/type.js';
import { isDate } from 'node:util/types';

// The length of the column, in characters.
const ERROR_MAX_LENGTH = 500;

export const ABANDONED_RUN_ERROR = 'The run passed its deadline without an outcome: its process stopped or hung';

const JOB_NAMES = Object.freeze(Object.values(JOB));
const FINAL_STATUSES = Object.freeze([JOB_RUN_STATUS.DONE, JOB_RUN_STATUS.FAILED]);

// Under READ COMMITTED the locking read takes no gap lock: under REPEATABLE READ the lock past the end of its range
// would hold back the claim of a new slot until the delete commits.
const CLEANUP_TRANSACTION = Object.freeze({ isolation: ISOLATION_LEVEL.READ_COMMITTED, retry: true });

const STATEMENTS = Object.freeze({
  claim: `
    INSERT INTO job_runs (id, job, slot, status, started_at, deadline_at)
    VALUES (:id, :job, :slot, :running, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3) + INTERVAL :deadlineMicroseconds MICROSECOND)
  `,
  skip: 'INSERT INTO job_runs (id, job, slot, status, finished_at) VALUES (:id, :job, :slot, :skipped, CURRENT_TIMESTAMP(3))',
  readRunning: `
    SELECT id, job, slot, started_at, deadline_at, CURRENT_TIMESTAMP(3) AS now
    FROM job_runs FORCE INDEX (idx_job_runs_status)
    WHERE status = :running
  `,
  abandon: `
    UPDATE job_runs FORCE INDEX (PRIMARY)
    SET status = :failed, finished_at = CURRENT_TIMESTAMP(3), error = :error
    WHERE id IN (:ids) AND status = :running AND deadline_at <= CURRENT_TIMESTAMP(3)
  `,
  finish: `
    UPDATE job_runs
    SET status = :status, finished_at = CURRENT_TIMESTAMP(3), result = :result, error = :error
    WHERE id = :id AND status = :running
  `,
  readLastResult: `
    SELECT result
    FROM job_runs FORCE INDEX (${UNIQUE_INDEX.JOB_RUNS_JOB_SLOT})
    WHERE job = :job AND status = :done
    ORDER BY finished_at DESC, slot DESC
    LIMIT 1
  `,
  takeOld: `
    SELECT id
    FROM job_runs FORCE INDEX (idx_job_runs_slot)
    WHERE slot < CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND AND status <> :running
    ORDER BY slot, id
    LIMIT :limit
    FOR UPDATE SKIP LOCKED
  `,
});

// No read of job_runs is cached, so the statements of this file move no version of the table: nothing reads those versions.
function run(sql, binding) {
  return getDb().query(sql, binding);
}

function assertJob(job, signature) {
  if (!JOB_NAMES.includes(job)) {
    throw new TypeError(`${signature} requires job to be one of ${JOB_NAMES.join(', ')}`);
  }
}

function assertSlot({ job, slot }, signature) {
  assertJob(job, signature);

  if (!isDate(slot) || !isNumber(slot.getTime())) {
    throw new TypeError(`${signature} requires slot to be a valid Date: the start of the slot`);
  }
}

// Each slot of a job is decided once, by the process whose row lands first. The duplicate is told by its index:
// INSERT IGNORE would hide a value too long the same way.
async function insertUnlessDecided(sql, binding) {
  try {
    await run(sql, binding);
  } catch (error) {
    if (findUniqueViolation(error)?.constraint === UNIQUE_INDEX.JOB_RUNS_JOB_SLOT) {
      return false;
    }

    throw error;
  }

  return true;
}

// The deadline runs by the clock of the database, which every process shares. The id comes from the caller: a claim
// whose answer was lost is looked for by it among the runs under way.
export async function claimRun({
  id,
  job,
  slot,
  timeoutMs,
} = {}) {
  const signature = 'claimRun({ id, job, slot, timeoutMs })';

  if (!isUuid(id)) {
    throw new TypeError(`${signature} requires id: the UUID of the run`);
  }

  assertSlot({ job, slot }, signature);

  if (!isNumber(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`${signature} requires timeoutMs: the milliseconds the run may take, above zero`);
  }

  const finishGraceMs = convertStringToMs(getContext().config.schedule.finishGrace);
  const isClaimed = await insertUnlessDecided(STATEMENTS.claim, {
    id,
    job,
    slot,
    running: JOB_RUN_STATUS.RUNNING,
    deadlineMicroseconds: convertMsToMicroseconds(timeoutMs + finishGraceMs),
  });

  return isClaimed
    ? { id }
    : null;
}

export async function skipSlot({ job, slot } = {}) {
  assertSlot({ job, slot }, 'skipSlot({ job, slot })');

  return insertUnlessDecided(STATEMENTS.skip, {
    id: uuidv7(),
    job,
    slot,
    skipped: JOB_RUN_STATUS.SKIPPED,
  });
}

export async function readRunningRuns() {
  const { rows } = await run(STATEMENTS.readRunning, { running: JOB_RUN_STATUS.RUNNING });

  return rows.map((row) => rowToCamel(row));
}

export async function abandonRuns(ids) {
  if (!isArray(ids) || !ids.every((id) => isUuid(id))) {
    throw new TypeError('abandonRuns(ids) requires the ids of runs');
  }

  if (!ids.length) {
    return 0;
  }

  const { affectedRows } = await run(STATEMENTS.abandon, {
    ids,
    failed: JOB_RUN_STATUS.FAILED,
    running: JOB_RUN_STATUS.RUNNING,
    error: ABANDONED_RUN_ERROR,
  });

  return affectedRows;
}

// A run taken for abandoned meanwhile keeps that outcome: its slot may already run again elsewhere.
export async function finishRun({
  id,
  status,
  result = null,
  error = null,
} = {}) {
  const signature = 'finishRun({ id, status, result, error })';

  if (!isUuid(id) || !FINAL_STATUSES.includes(status)) {
    throw new TypeError(`${signature} requires the id of a run and its outcome: ${FINAL_STATUSES.join(' or ')}`);
  }

  if (result !== null && !isObject(result)) {
    throw new TypeError(`${signature} requires result to be a plain object or null`);
  }

  const { affectedRows } = await run(STATEMENTS.finish, {
    id,
    status,
    running: JOB_RUN_STATUS.RUNNING,
    result: result === null
      ? null
      : JSON.stringify(toJsonTree(result)),
    error: toErrorText(error, ERROR_MAX_LENGTH),
  });

  return affectedRows > 0;
}

// Of the run that ended last, not of the latest slot: a run by hand takes the moment of its claim for its slot, and a
// slot of the schedule caught up after it is older and ends later.
export async function readLastCursor(job) {
  assertJob(job, 'readLastCursor(job)');

  const { rows: [row = null] } = await run(STATEMENTS.readLastResult, { job, done: JOB_RUN_STATUS.DONE });

  return row?.result?.cursor ?? null;
}

async function deleteBatch(keepMicroseconds, limit) {
  const { rows } = await run(STATEMENTS.takeOld, { keepMicroseconds, limit, running: JOB_RUN_STATUS.RUNNING });

  return deleteByIds(TABLE.JOB_RUNS, rows.map((row) => row.id));
}

// A run under way stays whatever its age: its process records its outcome there.
export async function deleteOldRuns({ keepFor, limit } = {}) {
  if (!isPositiveDuration(keepFor) || !isPositiveInteger(limit)) {
    throw new TypeError('deleteOldRuns({ keepFor, limit }) requires keepFor to be a duration above zero and limit a positive integer');
  }

  const keepMicroseconds = convertStringToMicroseconds(keepFor);

  return withTransaction(() => deleteBatch(keepMicroseconds, limit), CLEANUP_TRANSACTION);
}
