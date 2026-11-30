import { alert } from '#core/alert/index.js';
import { readErrorCause } from '#core/alert/message.js';
import { getContext, runInContext } from '#core/context/index.js';
import { isOutcomeUnknown } from '#core/db/error.js';
import { now } from '#core/db/index.js';
import { JOB_HANDLERS } from '#core/scheduler/jobs.js';
import {
  ABANDONED_RUN_ERROR,
  abandonRuns,
  claimRun,
  finishRun,
  readLastCursor,
  readRunningRuns,
  skipSlot,
} from '#core/scheduler/runs.js';
import { assertSchedule, readSchedulePeriodMs, readSlotStart } from '#core/scheduler/slot.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { unique } from '#utils/array.js';
import { assertSignal, createTimeoutError, mapSeries } from '#utils/async.js';
import {
  assertDurations,
  convertStringToMs,
  isPositiveDuration,
  readDurationMs,
  toDate,
} from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import {
  isArray,
  isBoolean,
  isFunction,
  isNonEmptyString,
  isObject,
  isPositiveInteger,
} from '#utils/type.js';

const JOB_NAMES = Object.freeze(Object.values(JOB));
const SCHEDULE_DURATION_KEYS = Object.freeze(['tickInterval', 'tickStaleAfter', 'finishGrace']);

const SETTING_RULES = Object.freeze({
  batchSize: Object.freeze({ isValid: isPositiveInteger, what: 'a positive integer' }),
  maxBatches: Object.freeze({ isValid: isPositiveInteger, what: 'a positive integer' }),
  keepFor: Object.freeze({ isValid: isPositiveDuration, what: 'a duration above zero' }),
  minAge: Object.freeze({ isValid: isPositiveDuration, what: 'a duration above zero' }),
});

const REFUSED_STATUS = 'refused';
const KEY_SEPARATOR = ':';
const ABANDONED_KEY = 'job-abandoned';
const FAILED_KEY = 'job-failed';

const STARTED_MESSAGE = 'Scheduler started';
const TICK_FAILED_MESSAGE = 'Scheduler tick failed: the next tick tries again';
const SKIPPED_MESSAGE = 'Scheduled job skipped: its previous run is still under way';
const ABANDONED_MESSAGE = 'Scheduled job abandoned: its run passed its deadline without an outcome';
const DONE_MESSAGE = 'Scheduled job done';
const CAPPED_MESSAGE = 'Scheduled job stopped at its ceiling: the rest waits for the next slot';
const STOPPED_MESSAGE = 'Scheduled job stopped with the worker: the rest waits for the next slot';
const FAILED_MESSAGE = 'Scheduled job failed';
const LATE_MESSAGE = 'Scheduled job ended after its run was taken for abandoned: its outcome is not recorded';
const UNRECORDED_MESSAGE = 'Scheduled job could not record its outcome: its run is taken for abandoned once its deadline passes';

const ABANDONED_TITLE = 'Scheduled job abandoned';
const FAILED_TITLE = 'Scheduled job failed';
const FAILED_ALERT_MESSAGE = 'A scheduled job failed: its next slot runs it again';

const NO_SETTINGS_REASON = 'the job has no settings in config.schedule.jobs';
const BUSY_REASON = 'its previous run is still under way';
const TAKEN_REASON = 'another run of the job took the same moment';
const STOPPED_REASON = 'it was stopped before its run started';

function toJobLabel(name) {
  return `config.schedule.jobs["${name}"]`;
}

function isRequiresRight(requires) {
  return requires === undefined || (isArray(requires) && requires.every((key) => Object.hasOwn(SETTING_RULES, key)));
}

function assertHandler(name, handler) {
  const isSwitchRight = handler?.isEnabled === undefined
    || (isFunction(handler.isEnabled) && isNonEmptyString(handler.offReason));
  const isResumableRight = handler?.isResumable === undefined || isBoolean(handler.isResumable);

  if (!isObject(handler) || !isFunction(handler.run) || !isRequiresRight(handler.requires) || !isSwitchRight || !isResumableRight) {
    throw new TypeError(`The handler of "${name}" requires run to be a function, requires a list of ${Object.keys(SETTING_RULES).join(', ')}, isResumable a boolean, and isEnabled a function together with offReason, the reason a job it keeps off is off`);
  }
}

function assertJobSettings(name, settings, handler) {
  const label = toJobLabel(name);

  if (!isObject(settings)) {
    throw new TypeError(`${label} requires the settings of the job: a plain object`);
  }

  assertSchedule(settings.schedule, `${label}.schedule`);

  if (!isPositiveDuration(settings.timeout)) {
    throw new TypeError(`${label} requires timeout to be a duration above zero`);
  }

  (handler.requires ?? []).forEach((key) => {
    if (!SETTING_RULES[key].isValid(settings[key])) {
      throw new TypeError(`${label} requires ${key} to be ${SETTING_RULES[key].what}`);
    }
  });
}

function assertJob(name, settings, handlers) {
  if (!JOB_NAMES.includes(name)) {
    throw new TypeError(`config.schedule.jobs has "${name}", which is none of JOB: ${JOB_NAMES.join(', ')}`);
  }

  if (!Object.hasOwn(handlers, name)) {
    throw new TypeError(`${toJobLabel(name)} has no handler to run it`);
  }

  assertHandler(name, handlers[name]);
  assertJobSettings(name, settings, handlers[name]);
}

function assertRunsKept(jobs) {
  const settings = jobs[JOB.JOB_RUN_CLEANUP];

  if (!settings) {
    return false;
  }

  const keepForMs = readDurationMs(settings.keepFor);
  const longestPeriodMs = Math.max(...Object.values(jobs).map((job) => readSchedulePeriodMs(job.schedule)));

  if (keepForMs === null || keepForMs <= longestPeriodMs) {
    throw new TypeError(`${toJobLabel(JOB.JOB_RUN_CLEANUP)} requires keepFor to be longer than the period of every job: the run of a current slot would be deleted, and the slot run again`);
  }

  return true;
}

function assertFilesKept(config) {
  const settings = config.schedule.jobs[JOB.STORAGE_CLEANUP];

  if (!settings) {
    return false;
  }

  const minAgeMs = readDurationMs(settings.minAge);
  const requestMs = convertStringToMs(config.app.requestTimeout) + convertStringToMs(config.db.transactionTimeout);

  if (minAgeMs === null || minAgeMs <= convertStringToMs(config.worker.lease) || minAgeMs <= requestMs) {
    throw new TypeError(`${toJobLabel(JOB.STORAGE_CLEANUP)} requires minAge to be longer than config.worker.lease, and than config.app.requestTimeout and config.db.transactionTimeout together: a younger file may belong to a task or a request that has not committed its row yet`);
  }

  return true;
}

function assertStuckCheck(config) {
  const settings = config.schedule.jobs[JOB.OUTBOX_STUCK_CHECK];

  if (!settings) {
    return false;
  }

  if (readSchedulePeriodMs(settings.schedule) >= convertStringToMs(config.worker.stuckAfter)) {
    throw new TypeError(`${toJobLabel(JOB.OUTBOX_STUCK_CHECK)} requires a period shorter than config.worker.stuckAfter: a stuck row would wait longer than that to be reported`);
  }

  return true;
}

function assertCodesKept(config) {
  const settings = config.schedule.jobs[JOB.VERIFICATION_CODE_CLEANUP];

  if (!settings) {
    return false;
  }

  const keepForMs = readDurationMs(settings.keepFor);
  const windowMs = readDurationMs(config.verification.dailyWindow);

  if (keepForMs === null || windowMs === null || keepForMs < windowMs) {
    throw new TypeError(`${toJobLabel(JOB.VERIFICATION_CODE_CLEANUP)} requires keepFor not to be shorter than config.verification.dailyWindow: the daily caps count the codes it would delete`);
  }

  return true;
}

// For the entrypoints as well, before they connect. A job of JOB without settings is off.
export function assertScheduleConfig(config, { handlers = JOB_HANDLERS } = {}) {
  const sections = [config?.schedule, config?.schedule?.jobs, config?.worker, config?.app, config?.db, config?.verification];

  if (!sections.every((section) => isObject(section))) {
    throw new TypeError('assertScheduleConfig(config) requires the result of createConfig()');
  }

  if (!isObject(handlers)) {
    throw new TypeError('assertScheduleConfig(config, { handlers }) requires handlers: the handler of each job, by its name');
  }

  const { schedule } = config;

  assertDurations(schedule, SCHEDULE_DURATION_KEYS, 'config.schedule');

  if (convertStringToMs(schedule.tickStaleAfter) <= convertStringToMs(schedule.tickInterval)) {
    throw new TypeError('config.schedule requires tickStaleAfter to be longer than tickInterval');
  }

  Object.entries(schedule.jobs).forEach(([name, settings]) => assertJob(name, settings, handlers));
  assertRunsKept(schedule.jobs);
  assertFilesKept(config);
  assertStuckCheck(config);
  assertCodesKept(config);

  return true;
}

function toJob(config, handlers, name) {
  if (!Object.hasOwn(config.schedule.jobs, name)) {
    return { name, isOn: false, offReason: NO_SETTINGS_REASON };
  }

  const settings = config.schedule.jobs[name];
  const handler = handlers[name];
  const isOn = !handler.isEnabled || handler.isEnabled(config) === true;

  return {
    name,
    settings,
    handler,
    timeoutMs: convertStringToMs(settings.timeout),
    isOn,
    offReason: isOn
      ? null
      : handler.offReason,
  };
}

function describeRun(run) {
  return { name: run.job.name, slot: run.slot };
}

async function abandonRun(row) {
  if (!(await abandonRuns([row.id]))) {
    return false;
  }

  getContext().log.warn({
    job: {
      name: row.job,
      slot: row.slot,
      startedAt: row.startedAt,
      deadlineAt: row.deadlineAt,
    },
  }, ABANDONED_MESSAGE);

  await alert({
    title: ABANDONED_TITLE,
    dedupeKey: [ABANDONED_KEY, row.job].join(KEY_SEPARATOR),
    error: { message: ABANDONED_RUN_ERROR, job: row.job, slot: row.slot },
  });

  return true;
}

// The rows of the runs under way that are not past their deadline. One past it is taken for abandoned whoever holds it:
// its process stopped or hung, and an outcome that comes later is not recorded. Each is abandoned apart, so only the
// process whose update changed the row reports it.
async function abandonExpiredRuns() {
  const running = await readRunningRuns();
  const expired = running.filter((row) => row.deadlineAt.getTime() <= row.now.getTime());

  await Promise.all(expired.map((row) => abandonRun(row)));

  return running.filter((row) => !expired.includes(row));
}

function createRun(job, { id, slot }) {
  return {
    id,
    job,
    slot,
    controller: new AbortController(),
    isStopped: false,
    startedAt: performance.now(),
    work: null,
  };
}

// A run its signal has already ended is not stopped by stop(): what ended it was its timeout.
function abortRun(run) {
  if (run.controller.signal.aborted) {
    return false;
  }

  run.isStopped = true;
  run.controller.abort();

  return true;
}

function toOutcome(status, {
  count = null,
  isCapped = false,
  cursor = null,
  error = null,
} = {}) {
  return {
    status,
    count,
    isCapped,
    cursor,
    error,
  };
}

function toDone(result) {
  return toOutcome(JOB_RUN_STATUS.DONE, {
    count: result?.count ?? null,
    isCapped: result?.isCapped === true,
    cursor: result?.cursor ?? null,
  });
}

function readCursor(job) {
  return job.handler.isResumable === true
    ? readLastCursor(job.name)
    : null;
}

// A job that gives up at stop() by throwing the reason of its signal has stopped, not failed: the next run starts from
// the cursor this one was given.
async function runHandler(run) {
  const { signal } = run.controller;
  let cursor = null;

  try {
    cursor = await readCursor(run.job);

    return toDone(await run.job.handler.run({
      settings: run.job.settings,
      slot: run.slot,
      signal,
      cursor,
    }));
  } catch (error) {
    return run.isStopped && error === signal.reason
      ? toDone({ isCapped: true, cursor })
      : toOutcome(JOB_RUN_STATUS.FAILED, { error });
  }
}

// The timer is unref'd: the work of a job keeps the process up by itself, and a deadline over no work ends nothing.
async function runInTime(run) {
  const { job, controller } = run;
  const timeoutError = createTimeoutError(`The job "${job.name}" ran past its timeout of ${job.settings.timeout}`);
  const timer = setTimeout(() => controller.abort(timeoutError), job.timeoutMs);

  timer.unref();

  try {
    const outcome = await runHandler(run);

    // Read as the work ends: a stop() that lands while the outcome is recorded must not turn a run that reached its
    // ceiling into a stopped one.
    return { ...outcome, isStopped: run.isStopped };
  } finally {
    clearTimeout(timer);
  }
}

async function recordOutcome(run, outcome) {
  const finish = outcome.status === JOB_RUN_STATUS.DONE
    ? { status: outcome.status, result: { count: outcome.count, isCapped: outcome.isCapped, cursor: outcome.cursor } }
    : { status: outcome.status, error: outcome.error };

  try {
    return await finishRun({ id: run.id, ...finish });
  } catch (err) {
    getContext().log.error({ err, job: describeRun(run) }, UNRECORDED_MESSAGE);

    return null;
  }
}

function readDoneMessage(outcome) {
  if (!outcome.isCapped) {
    return DONE_MESSAGE;
  }

  return outcome.isStopped
    ? STOPPED_MESSAGE
    : CAPPED_MESSAGE;
}

function logDone(run, outcome) {
  const { log } = getContext();
  const message = readDoneMessage(outcome);
  const fields = {
    job: {
      ...describeRun(run),
      count: outcome.count,
      isCapped: outcome.isCapped,
      durationMs: Math.round(performance.now() - run.startedAt),
    },
  };

  if (message === CAPPED_MESSAGE) {
    log.warn(fields, message);
  } else {
    log.info(fields, message);
  }

  return true;
}

// The cause is what one failure shares with its repeats: the text of an error may name a row, and a key of each would
// never dedupe.
async function reportFailure(run, error) {
  getContext().log.error({ err: error, job: describeRun(run) }, FAILED_MESSAGE);

  await alert({
    title: FAILED_TITLE,
    dedupeKey: [FAILED_KEY, run.job.name, readErrorCause(error)].join(KEY_SEPARATOR),
    error: {
      message: FAILED_ALERT_MESSAGE,
      job: run.job.name,
      slot: run.slot,
      cause: error,
    },
  });

  return true;
}

// Never rejects: nobody awaits a run the tick has started but stop().
async function executeRun(run) {
  const outcome = await runInTime(run);
  const isRecorded = await recordOutcome(run, outcome);

  if (isRecorded === false) {
    getContext().log.warn({ job: describeRun(run) }, LATE_MESSAGE);
  }

  if (outcome.status === JOB_RUN_STATUS.DONE) {
    logDone(run, outcome);
  } else {
    await reportFailure(run, outcome.error);
  }

  return outcome;
}

async function holdRun(state, run) {
  try {
    return await executeRun(run);
  } finally {
    state.runs.delete(run);
  }
}

// A claim that was on its way when stop() came starts its run aborted, and stop() waits for it with the others.
function startRun(state, job, claimed) {
  const run = createRun(job, claimed);

  state.runs.add(run);

  if (state.isStopped) {
    abortRun(run);
  }

  run.work = holdRun(state, run);

  return true;
}

async function skip(job, slot) {
  if (await skipSlot({ job: job.name, slot })) {
    getContext().log.info({ job: { name: job.name, slot } }, SKIPPED_MESSAGE);
  }

  return true;
}

function claimSlot(job, slot, id) {
  return claimRun({
    id,
    job: job.name,
    slot,
    timeoutMs: job.timeoutMs,
  });
}

// A claim whose answer was lost may have landed all the same: the next tick looks for its row among the runs under way.
async function claimOrRemember(state, job, slot) {
  const id = uuidv7();

  try {
    return await claimSlot(job, slot, id);
  } catch (error) {
    if (isOutcomeUnknown(error)) {
      state.unknownClaims.set(id, job);
    }

    throw error;
  }
}

async function claim(state, job, slot) {
  const claimed = await claimOrRemember(state, job, slot);

  if (claimed) {
    startRun(state, job, { id: claimed.id, slot });
  }

  return true;
}

// A claim whose row is under way landed, and its run starts as a claimed one does. One whose row is not never landed,
// or was abandoned with the runs past their deadline.
function takeUpClaims(state, live) {
  live.filter((row) => state.unknownClaims.has(row.id)).forEach((row) => {
    const job = state.unknownClaims.get(row.id);

    startRun(state, job, { id: row.id, slot: row.slot });
    state.decided.set(job.name, row.slot.getTime());
  });
  state.unknownClaims.clear();

  return true;
}

// A slot is decided once a row of this process or of another holds it. After stop() nothing is claimed: an undecided
// slot runs at the next start, a claimed one would end at once.
async function decideSlot(state, { job, slotMs }, live) {
  if (state.isStopped) {
    return false;
  }

  const slot = toDate(slotMs);

  if (live.some((run) => run.job === job.name)) {
    await skip(job, slot);
  } else {
    await claim(state, job, slot);
  }

  state.decided.set(job.name, slotMs);

  return true;
}

function readDueSlots(state, nowMs) {
  return state.jobs
    .map((job) => ({ job, slotMs: readSlotStart(job.settings.schedule, nowMs) }))
    .filter(({ job, slotMs }) => state.decided.get(job.name) !== slotMs);
}

// By the clock of the database: the slots of every replica start at the same moment. The runs under way are read for a
// claim whose answer was lost also when no slot is due.
async function decideDueSlots(state) {
  const nowMs = (await now()).getTime();

  if (!readDueSlots(state, nowMs).length && !state.unknownClaims.size) {
    return false;
  }

  const live = await abandonExpiredRuns();

  takeUpClaims(state, live);
  await mapSeries(readDueSlots(state, nowMs), (entry) => decideSlot(state, entry, live));

  return true;
}

function startTick(state) {
  state.tickTimer = null;
  state.tick = runTick(state);

  return true;
}

// Armed again once the tick is done, so a slow one never runs beside itself. The timer is unref'd: the poll timer of the
// worker keeps the process up.
async function runTick(state) {
  try {
    await decideDueSlots(state);
  } catch (err) {
    state.context.log.error({ err }, TICK_FAILED_MESSAGE);
  }

  state.tick = null;
  state.lastTickPerfNow = performance.now();

  if (state.isStopped) {
    return false;
  }

  state.isRunning = true;
  state.tickTimer = setTimeout(() => startTick(state), state.tickMs);
  state.tickTimer.unref();

  return true;
}

// The tick under way may still start a run: it is awaited before the runs are.
async function stopOnce(state) {
  state.isStopped = true;
  state.isRunning = false;
  clearTimeout(state.tickTimer);
  state.tickTimer = null;
  state.runs.forEach((run) => abortRun(run));
  await state.tick;
  await Promise.all(Array.from(state.runs, (run) => run.work));

  return true;
}

function stop(state) {
  state.stopping ??= stopOnce(state);

  return state.stopping;
}

function readState(state) {
  return {
    isRunning: state.isRunning,
    lastTickPerfNow: state.lastTickPerfNow,
    running: unique(Array.from(state.runs, (run) => run.job.name)),
  };
}

// Every job of JOB is in one of the two lists of the start line: one without settings is off.
function start(context, handlers) {
  const jobs = JOB_NAMES.map((name) => toJob(context.config, handlers, name));
  const state = {
    context,
    jobs: jobs.filter((job) => job.isOn),
    decided: new Map(),
    unknownClaims: new Map(),
    runs: new Set(),
    tickMs: convertStringToMs(context.config.schedule.tickInterval),
    tickTimer: null,
    tick: null,
    lastTickPerfNow: null,
    isRunning: false,
    isStopped: false,
    stopping: null,
  };

  context.log.info({
    scheduler: {
      jobs: state.jobs.map((job) => job.name),
      off: jobs.filter((job) => !job.isOn).map((job) => ({ job: job.name, reason: job.offReason })),
    },
  }, STARTED_MESSAGE);

  startTick(state);

  return Object.freeze({ stop: () => stop(state), readState: () => readState(state) });
}

// The jobs of config.schedule, each slot of a job run once whatever the number of replicas. Everything runs in the
// context it is given.
export function startScheduler(context, { handlers = JOB_HANDLERS } = {}) {
  if (!isObject(context) || !isObject(context.config) || !context.db) {
    throw new TypeError('startScheduler(context, { handlers }) requires the context of the worker, with its database');
  }

  assertScheduleConfig(context.config, { handlers });

  return runInContext(context, () => start(context, handlers));
}

function refuse(reason) {
  return { status: REFUSED_STATUS, reason };
}

// A signal ends a run as stop() does: its row gets its outcome, not the deadline of an abandoned run.
async function runStoppable(run, signal) {
  function onAbort() {
    abortRun(run);
  }

  if (signal?.aborted) {
    abortRun(run);
  }

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    return await executeRun(run);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function isUnderWay(id) {
  try {
    return (await readRunningRuns()).some((row) => row.id === id);
  } catch {
    return false;
  }
}

// A claim whose answer was lost may have landed all the same: its row found under way is the row of this run.
async function claimOnce(job, slot) {
  const id = uuidv7();

  try {
    return await claimSlot(job, slot, id);
  } catch (error) {
    if (isOutcomeUnknown(error) && await isUnderWay(id)) {
      return { id };
    }

    throw error;
  }
}

async function claimAndRun(job, signal) {
  const live = await abandonExpiredRuns();

  if (live.some((row) => row.job === job.name)) {
    return refuse(BUSY_REASON);
  }

  if (signal?.aborted) {
    return refuse(STOPPED_REASON);
  }

  const slot = await now();
  const claimed = await claimOnce(job, slot);

  if (!claimed) {
    return refuse(TAKEN_REASON);
  }

  const run = createRun(job, { id: claimed.id, slot });
  const outcome = await runStoppable(run, signal);

  return {
    status: outcome.status,
    count: outcome.count,
    isCapped: outcome.isCapped,
    isStopped: outcome.isStopped,
    error: outcome.error,
  };
}

// The slot of a run by hand is the moment of its claim: a scheduled slot of the job stays as it was.
export async function runJobOnce(name, { handlers = JOB_HANDLERS, signal } = {}) {
  const signature = 'runJobOnce(name, { handlers, signal })';

  if (!JOB_NAMES.includes(name)) {
    throw new TypeError(`${signature} requires the name of a job: ${JOB_NAMES.join(', ')}`);
  }

  assertSignal(signal, signature);

  const { config } = getContext();

  assertScheduleConfig(config, { handlers });

  const job = toJob(config, handlers, name);

  return job.isOn
    ? claimAndRun(job, signal)
    : refuse(job.offReason);
}
