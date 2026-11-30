import { readArgs } from '#config/arg.js';
import { initEnv } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { absPath } from '#config/path.js';
import { alert, closeRedisAfterAlerts } from '#core/alert/index.js';
import { readErrorCause } from '#core/alert/message.js';
import { invalidateCacheTables, retryPendingCacheBumps } from '#core/cache/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import { makeMigrations, MIGRATION_DIRECTORY } from '#core/db/migration-file.js';
import {
  getMigrationStatus,
  migrateDown,
  migrateFresh,
  migrateUp,
  verifyMigrations,
} from '#core/db/migrator.js';
import { describeError } from '#core/error/describe.js';
import { createLogger } from '#core/logger/index.js';
import { handleStopSignals } from '#core/process/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { MIGRATION_DIRECTION } from '#enums/migration-direction.js';
import { MIGRATION_STATE } from '#enums/migration-state.js';
import { MIGRATION_TYPE } from '#enums/migration-type.js';
import { TABLE } from '#enums/table.js';
import { toUtcIso } from '#utils/date.js';
import nodePath from 'node:path';
import { argv } from 'node:process';

const {
  UP,
  DOWN,
  STATUS,
  MAKE,
  VERIFY,
  FRESH,
} = MIGRATION_DIRECTION;

const ARG_NAMES = Object.freeze(['direction', 'type', 'names', 'names-exclude', 'dry-run']);

// What a direction takes besides itself: an argument that would do nothing is refused, not passed over.
const DIRECTION_ARGS = Object.freeze({
  [UP]: ['type', 'names', 'names-exclude', 'dry-run'],
  [DOWN]: ['type', 'names', 'names-exclude', 'dry-run'],
  [STATUS]: ['type'],
  [MAKE]: ['type', 'names', 'dry-run'],
  [VERIFY]: [],
  [FRESH]: ['dry-run'],
});

const TYPE_LABELS = Object.freeze({
  [MIGRATION_TYPE.MIGRATION]: 'Migration',
  [MIGRATION_TYPE.SEED]: 'Seed',
});
const DIRECTION_LABELS = Object.freeze({ [VERIFY]: 'Verify', [FRESH]: 'Fresh' });

const STATE_MARKS = Object.freeze({
  [MIGRATION_STATE.PENDING]: '⏳',
  [MIGRATION_STATE.APPLIED]: '✅',
  [MIGRATION_STATE.RUNNING]: '⏳',
  [MIGRATION_STATE.DIRTY]: '❌',
  [MIGRATION_STATE.CHANGED]: '⚠️',
  [MIGRATION_STATE.MISSING]: '⚠️',
});
const STATE_TEXTS = Object.freeze({
  [MIGRATION_STATE.PENDING]: 'pending',
  [MIGRATION_STATE.APPLIED]: 'applied',
  [MIGRATION_STATE.RUNNING]: 'running now',
  [MIGRATION_STATE.DIRTY]: 'dirty, its run failed or was cut short',
  [MIGRATION_STATE.CHANGED]: 'changed after it was applied',
  [MIGRATION_STATE.MISSING]: 'applied, not known to this build',
});

// The lines of the migrator are the output: a query of the pool is not logged beside them, a warning is. Of the clients
// of Redis only an error is: the run says itself, in a line of its own, when the cache did not take the bump.
const LOG_LEVEL = 'warn';
const REDIS_LOG_LEVEL = 'error';

const CHANGING_DIRECTIONS = Object.freeze([UP, DOWN, FRESH]);
const STOPPABLE_DIRECTIONS = Object.freeze([UP, DOWN, FRESH, VERIFY]);

// The failure of a deploy step that nobody may be watching; on the machine of a developer an alert would be noise.
const ALERTED_DIRECTIONS = Object.freeze([UP, DOWN]);
const ALERT_TITLE = 'Migration failed';
const ALERT_KEY = 'migration-failed';
const KEY_SEPARATOR = ':';

// Every table: which of them the files changed is not known, and an entry cached before the run must not be read after it.
const CACHED_TABLES = Object.freeze(Object.values(TABLE));

const EXIT_OK = 0;
const EXIT_FAILED = 1;

function readOptions(args) {
  const values = readArgs(ARG_NAMES, args);
  const { direction } = values;

  if (!direction) {
    throw new Error(`--direction is required: one of ${Object.values(MIGRATION_DIRECTION).join(', ')}`);
  }

  const refused = Object.keys(values).find((name) => name !== 'direction' && !DIRECTION_ARGS[direction].includes(name));

  if (refused) {
    throw new Error(`--${refused} does not go with --direction=${direction}`);
  }

  return {
    direction,
    type: values.type ?? MIGRATION_TYPE.MIGRATION,
    names: values.names,
    namesExclude: values['names-exclude'],
    isDryRun: values['dry-run'] ?? false,
  };
}

function readLabel({ direction, type }) {
  return DIRECTION_LABELS[direction] ?? TYPE_LABELS[type];
}

function count(total, noun) {
  return `${total} ${noun}${total === 1 ? '' : 's'}`;
}

function countFiles(files, direction, type) {
  return count(files.length, `${direction} ${type}`);
}

function createEvents({ label, print, startedFiles }) {
  return {
    onLockWait: () => print(`⏳ ${label} waiting: another migrator holds the lock of the database`),
    onFileStart: (file) => {
      startedFiles.push(file);
      print(`⏳ ${label} started: ${file}`);
    },
    onFileFinish: (file, durationMs) => print(`✅ ${label} finished: ${file} (${durationMs} ms)`),
  };
}

function printAhead({ label, print, options }, ahead) {
  if (ahead.length) {
    print(`⚠️ ${label} ahead: the database holds ${count(ahead.length, options.type)} this build does not know: ${ahead.join(', ')}`);
  }
}

function printRun(job, { files, isDryRun, ahead = [] }, direction) {
  const { label, print } = job;
  const total = countFiles(files, direction, job.options.type);

  printAhead(job, ahead);

  if (!files.length) {
    print(`⚠️ ${label} cancelled: nothing to do`);
  } else if (isDryRun) {
    files.forEach((file) => print(`⏳ ${label} would run: ${file}`));
    print(`🎉 ${label} dry run: ${total} would run`);
  } else {
    print(`🎉 ${label} succeeded: ${total} done`);
  }

  return EXIT_OK;
}

async function runUp(job) {
  return printRun(job, await migrateUp({ ...job.selection, signal: job.signal, ...createEvents(job) }), UP);
}

async function runDown(job) {
  return printRun(job, await migrateDown({ ...job.selection, signal: job.signal, ...createEvents(job) }), DOWN);
}

// What "fresh" has dropped is said whatever follows: a database that was emptied must never read as
// "cancelled: nothing to do".
async function runFresh(job) {
  const { label, print, signal } = job;
  const { directory, isDryRun } = job.selection;
  const { files, database } = await migrateFresh({
    directory, isDryRun, signal, ...createEvents(job),
  });
  const total = countFiles(files, UP, MIGRATION_TYPE.MIGRATION);

  if (isDryRun) {
    print(`⏳ ${label} would drop: the database "${database}" with everything in it`);
    files.forEach((file) => print(`⏳ ${label} would run: ${file}`));
    print(`🎉 ${label} dry run: the database would be dropped and ${total} would run`);
  } else {
    print(`🎉 ${label} succeeded: the database "${database}" was dropped and ${total} done; seeds are applied apart`);
  }

  return EXIT_OK;
}

function formatStatus(item) {
  const details = [
    STATE_TEXTS[item.state],
    item.batch !== null && `batch ${item.batch}`,
    item.batch !== null && toUtcIso(item.appliedAt),
    item.durationMs !== null && `${item.durationMs} ms`,
  ];

  return `${STATE_MARKS[item.state]} ${item.id}: ${details.filter(Boolean).join(', ')}`;
}

async function runStatus({ selection, label, print }) {
  const items = await getMigrationStatus({ directory: selection.directory, type: selection.type });

  if (!items.length) {
    print(`⚠️ ${label} status: nothing to show`);
  }

  items.forEach((item) => print(formatStatus(item)));

  return EXIT_OK;
}

async function runVerify(job) {
  const { label, print } = job;
  const {
    database, tableCount, differences, notes,
  } = await verifyMigrations({ directory: job.selection.directory, signal: job.signal, ...createEvents(job) });

  notes.forEach((note) => print(`⚠️ ${label} note: ${note}`));

  if (!differences.length) {
    print(`🎉 ${label} succeeded: "${database}" matches its migrations (${count(tableCount, 'table')})`);

    return EXIT_OK;
  }

  print(`❌ ${label} failed: "${database}" differs from its migrations`);
  differences.forEach((difference) => print(`   - ${difference}`));

  return EXIT_FAILED;
}

const COMMANDS = Object.freeze({
  [UP]: runUp,
  [DOWN]: runDown,
  [STATUS]: runStatus,
  [VERIFY]: runVerify,
  [FRESH]: runFresh,
});

function toProjectPath(path) {
  return nodePath.relative(absPath.root, path).split(nodePath.sep).join('/');
}

// Needs neither a database nor the environment: a clone without .env can make a migration.
async function runMake({ selection, label, print }) {
  const {
    names, type, directory, isDryRun,
  } = selection;

  if (!names) {
    throw new Error(`--names is required with --direction=${MAKE}: the names of the files to create`);
  }

  const paths = await makeMigrations({
    names, type, directory, isDryRun,
  });
  const verb = isDryRun
    ? 'would create'
    : 'created';

  paths.forEach((path) => print(`✅ ${label} ${verb}: ${toProjectPath(path)}`));

  return EXIT_OK;
}

// Where the run is going is said first: an environment may point at another server than the one meant.
function printTarget({ label, print }, config) {
  const {
    user, host, port, database,
  } = config.db;

  print(`⏳ ${label} target: ${user}@${host}:${port}/${database} (APP_MODE=${config.app.mode})`);
}

// Only a run that may change the database opens Redis. With a cache Redis of its own the main client is made beside
// it, and is never connected.
function createCacheClients({ direction, isDryRun }, redisConfig) {
  return CHANGING_DIRECTIONS.includes(direction) && !isDryRun
    ? createRedisClients(redisConfig, { log: createLogger({ level: REDIS_LOG_LEVEL }) })
    : null;
}

// A file that started counts: a run that failed on it may have changed the database all the same.
async function bumpTableVersions(job, { cacheRedis, config }) {
  if (!cacheRedis || !job.startedFiles.length) {
    return false;
  }

  await cacheRedis.whenReady();

  const isBumped = await invalidateCacheTables(CACHED_TABLES) || await retryPendingCacheBumps(cacheRedis);

  if (!isBumped) {
    job.print(`⚠️ ${job.label} cache not invalidated: ${cacheRedis.label} (${cacheRedis.address}) did not take the new versions of the tables: the cache serves what it held before the run until each entry's TTL ends (${config.cache.defaultTtl} unless the query set its own)`);
  }

  return isBumped;
}

// Only around a command that takes a signal, not around the check of the server nor the close: there the first signal
// ends the process, as it does a status.
async function runUntilSignal(job, config) {
  const command = COMMANDS[job.options.direction];

  if (!STOPPABLE_DIRECTIONS.includes(job.options.direction)) {
    return command(job);
  }

  const controller = new AbortController();
  const removeStopHandler = handleStopSignals({ stop: () => controller.abort(), echoWindow: config.app.signalEchoWindow });

  try {
    return await command({ ...job, signal: controller.signal });
  } finally {
    removeStopHandler();
  }
}

// The warning of a bump comes before the line of a failure: what went wrong with the run itself is the last line.
async function runAndBump(job, context) {
  try {
    return await runUntilSignal(job, context.config);
  } finally {
    await bumpTableVersions(job, context);
  }
}

// From the context of the run, before its Redis is closed; a run stopped by a signal is a failed step too. A dry run
// changes nothing, and whoever ran it reads its verdict.
async function alertFailure({ options }, config, error) {
  if (config.app.isDev || options.isDryRun || !ALERTED_DIRECTIONS.includes(options.direction)) {
    return false;
  }

  await alert({
    title: ALERT_TITLE,
    dedupeKey: [ALERT_KEY, options.type, options.direction, readErrorCause(error)].join(KEY_SEPARATOR),
    error,
  });

  return true;
}

// The server is checked before anything is read or written on it; "fresh" may be refused before the database
// is looked for, and what it runs afterwards goes through connections that are each checked.
async function runCommand(job, config) {
  const log = createLogger({ level: LOG_LEVEL });
  const db = createDb(config.db);
  const { direction } = job.options;

  printTarget(job, config);

  const clients = createCacheClients(job.options, config.redis);
  const context = createContext({
    config,
    log,
    db,
    cacheRedis: clients?.cacheRedis,
  });

  try {
    if (direction !== FRESH) {
      await db.verify();
    }

    // Before the run, so that the client is ready by its end; after the check of the server, so that a database that
    // does not answer leaves Redis alone.
    clients?.cacheRedis.connect();

    return await runInContext(context, () => runAndBump(job, context));
  } catch (error) {
    await runInContext(context, () => alertFailure(job, config, error));

    throw error;
  } finally {
    if (clients) {
      await closeRedisAfterAlerts(clients);
    }

    await db.close();
  }
}

// Resolves with the exit code and never rejects: whatever went wrong is the last line it prints.
export async function runMigrate({
  readConfig,
  args = argv.slice(2),
  directory = MIGRATION_DIRECTORY,
  print = console.log,
} = {}) {
  let label = TYPE_LABELS[MIGRATION_TYPE.MIGRATION];

  try {
    const options = readOptions(args);
    const { direction, ...selection } = options;
    const job = {
      options,
      selection: { ...selection, directory },
      label: readLabel(options),
      print,
      startedFiles: [],
    };

    label = job.label;

    return direction === MAKE
      ? await runMake(job)
      : await runCommand(job, readConfig());
  } catch (error) {
    print(`❌ ${label} failed: ${describeError(error)}`);

    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exitCode = await runMigrate({ readConfig: () => createConfig(initEnv()) });
}
