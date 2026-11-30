import { readArgs } from '#config/arg.js';
import { initEnv } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { closeRedisAfterAlerts } from '#core/alert/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import { assertMigrated } from '#core/db/migrator.js';
import { describeError } from '#core/error/describe.js';
import { createLogger } from '#core/logger/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { runJobOnce } from '#core/scheduler/index.js';
import { createStorage } from '#core/storage/index.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { argv } from 'node:process';

const ARG_NAMES = Object.freeze(['name']);
const LABEL = 'Job';

// The verdict line is the output; a run that failed or stopped at its ceiling writes its own line with the details.
const LOG_LEVEL = 'warn';

const CAPPED_NOTE = ' (stopped at its ceiling: the rest waits for the next run)';
const STOPPED_NOTE = ': the rest waits for the next run';

const STOP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM']);

const EXIT_OK = 0;
const EXIT_FAILED = 1;

function readName(args) {
  const { name } = readArgs(ARG_NAMES, args);

  if (!name) {
    throw new Error(`--name is required: npm run job -- --name=<job>, the job one of ${Object.values(JOB).join(', ')}`);
  }

  return name;
}

// The alerts of a run keep their dedupe and throttle in Redis, as those of the workers do: the run waits for it to be
// ready, and goes on without it.
function connectRedis(clients) {
  clients.redis.connect();
  clients.cacheRedis.connect();

  return Promise.all([clients.redis.whenReady(), clients.cacheRedis.whenReady()]);
}

function removeHandler(handler) {
  STOP_SIGNALS.forEach((signal) => process.off(signal, handler));

  return true;
}

// Only around the run, and once for both signals: a start that hangs on its database still ends at the first signal,
// and a second one of either kind during the run ends a run whose statement does not answer, as a process without a
// handler ends.
async function runUntilSignal(name) {
  const controller = new AbortController();

  function onSignal() {
    removeHandler(onSignal);
    controller.abort();
  }

  STOP_SIGNALS.forEach((signal) => process.on(signal, onSignal));

  try {
    return await runJobOnce(name, { signal: controller.signal });
  } finally {
    removeHandler(onSignal);
  }
}

// The services of the worker, made by the same factories: the job runs as a scheduled run of it would.
async function runInServices(name, config) {
  const log = createLogger({ level: LOG_LEVEL });
  const db = createDb(config.db);
  const clients = createRedisClients(config.redis, { log });
  const storage = createStorage(config.upload.storage, { baseUrl: config.app.url });
  const context = createContext({
    config,
    log,
    db,
    ...clients,
    storage,
  });

  try {
    await db.verify();
    await runInContext(context, () => assertMigrated());
    await connectRedis(clients);

    return await runInContext(context, () => runUntilSignal(name));
  } finally {
    await closeRedisAfterAlerts(clients);
    await db.close();
  }
}

function describeDone(name, { count, isCapped }) {
  const counted = count === null ? '' : `: ${count}`;
  const note = isCapped ? CAPPED_NOTE : '';

  return `✅ ${name} done${counted}${note}`;
}

function describeStopped(name, { count }) {
  const counted = count === null ? '' : ` after ${count}`;

  return `❌ ${name} stopped by a signal${counted}${STOPPED_NOTE}`;
}

// A run the signal came to after its last batch did its work whole.
function isCutShort(outcome) {
  return outcome.isStopped && outcome.isCapped;
}

function isComplete(outcome) {
  return outcome.status === JOB_RUN_STATUS.DONE && !isCutShort(outcome);
}

// A run that was not made is a refusal: runJobOnce() gives its reason instead of an outcome.
function describeOutcome(name, outcome) {
  if (outcome.status === JOB_RUN_STATUS.DONE) {
    return isCutShort(outcome)
      ? describeStopped(name, outcome)
      : describeDone(name, outcome);
  }

  return outcome.status === JOB_RUN_STATUS.FAILED
    ? `❌ ${name} failed: ${describeError(outcome.error)}`
    : `❌ ${name} refused: ${outcome.reason}`;
}

// Resolves with the exit code and never rejects: whatever went wrong is the line it prints.
export async function runJob({ readConfig, args = argv.slice(2), print = console.log } = {}) {
  let label = LABEL;

  try {
    const name = readName(args);

    label = name;

    const outcome = await runInServices(name, readConfig());

    print(describeOutcome(name, outcome));

    return isComplete(outcome)
      ? EXIT_OK
      : EXIT_FAILED;
  } catch (error) {
    print(`❌ ${label} failed: ${describeError(error)}`);

    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exitCode = await runJob({ readConfig: () => createConfig(initEnv()) });
}
