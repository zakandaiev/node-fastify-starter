import { createRedisConfig } from '#config/redis.js';
import {
  getMigrationStatus,
  migrateDown,
  migrateUp,
  verifyMigrations,
} from '#core/db/migrator.js';
import { MIGRATION_DIRECTION } from '#enums/migration-direction.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestEnv, TEST_ENV } from '#root/tests/helper/config.js';
import {
  connectAdmin,
  DATABASE_PREFIX,
  killSession,
  toLikePattern,
} from '#root/tests/helper/db.js';
import { createWorkDir, runNode, startNode } from '#root/tests/helper/process.js';
import { connectAdmin as connectRedisAdmin, readRedisEnv, removeKeys } from '#root/tests/helper/redis.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import { parseArgs } from 'node:util';

const MIGRATE = 'scripts/migrate.js';
const LOCK_PREFIX = 'migrator:';
const LOCK_GRANTED = 1;

const CHANGING_DIRECTIONS = Object.freeze([MIGRATION_DIRECTION.UP, MIGRATION_DIRECTION.DOWN, MIGRATION_DIRECTION.FRESH]);

const BY_HAND_REGEXP = /(?:DELETE FROM|UPDATE) _migrations .*?version = \d+(?: AND is_dirty = TRUE)?/g;
const KILL_REGEXP = /KILL \d+/;

const VARCHAR_REGEXP = /^varchar\((\d+)\)$/;
const LIST_CHECK_REGEXP = /^`\w+`(?: collate \w+)? in \((.+)\)$/;
const QUOTED_VALUE_REGEXP = /'([^']*)'/g;

// The files of the repository, in their order, as a test of the script or of an entrypoint on them names them.
export const REPOSITORY_MIGRATIONS = Object.freeze([
  '0001_users',
  '0002_user_identities',
  '0003_groups',
  '0004_group_scopes',
  '0005_user_groups',
  '0006_audit_logs',
  '0007_sessions',
  '0008_user_identities_email_verified',
  '0009_audit_logs_actor',
  '0010_users_avatar_key',
  '0011_notifications',
  '0012_tasks',
  '0013_job_runs',
  '0014_users_avatar_key_index',
  '0015_verification_codes',
  '0016_users_email_undeliverable',
  '0017_users_phone',
  '0018_notifications_delivery',
  '0019_users_telegram',
  '0020_users_notification_settings',
  '0021_sign_in_codes',
  '0022_api_keys',
  '0023_api_key_scopes',
  '0024_audit_logs_api_key',
  '0025_push_subscriptions',
  '0026_users_push_muted',
  '0027_push_subscriptions_web_push',
  '0028_provider_tokens',
]);
export const REPOSITORY_SEEDS = Object.freeze(['0001_groups']);

// The tables those files make, in the order of the files that create them.
export const REPOSITORY_TABLES = Object.freeze([
  'users',
  'user_identities',
  'groups',
  'group_scopes',
  'user_groups',
  'audit_logs',
  'sessions',
  'notifications',
  'tasks',
  'job_runs',
  'verification_codes',
  'sign_in_codes',
  'api_keys',
  'api_key_scopes',
  'push_subscriptions',
  'provider_tokens',
]);

// The words of the migrator that more than one test file compares a message with.
export const MIGRATION_TEXT = Object.freeze({
  NAMES_NO_DATABASE: 'a migration file works in the database it is applied to and never names one',
  TABLE_HELD: 'Lock wait timeout exceeded; try restarting transaction: another session holds what the statement waited for, an open transaction on its table most likely',
  REWRITTEN_NOTE: '. The up file is not the text the row was marked with: the UPDATE records the file as it is now; without "checksum" in it the row keeps the text it has, and the migration reads as changed',
});

// How a refusal names the live database it has found in front of a table; "found" is the name as the file spells it.
export function describeQualifiedName(found) {
  return `the name of the database in front of a table (${found}; a table or an alias of that name reads the same and needs another alias)`;
}

// "files" maps a path inside the directory to the text of the file: { '0001_users.up.sql': 'CREATE TABLE ...',
// 'seed/0001_groups.up.sql': 'INSERT ...' }. A file that exists is overwritten.
export async function writeMigrationFiles(directory, files) {
  await Promise.all(Object.entries(files).map(async ([name, sql]) => {
    const path = nodePath.join(directory, name);

    await mkdir(nodePath.dirname(path), { recursive: true });
    await writeFile(path, sql);
  }));
}

// A build that has lost some of its files: "names" are paths inside the directory, as in writeMigrationFiles().
export async function removeMigrationFiles(directory, names) {
  await Promise.all(names.map((name) => rm(nodePath.join(directory, name))));
}

// A directory of migrations of its own for one test, removed after it.
export async function createMigrationDir(t, files = {}) {
  const directory = await createWorkDir(t);

  await writeMigrationFiles(directory, files);

  return directory;
}

// The commands of the migrator, each run in the context of a pool: the one given here, or another for one call.
export function bindMigrator(defaultPool) {
  function readStatus(options, pool = defaultPool) {
    return pool.run(() => getMigrationStatus(options));
  }

  async function readStates(options, pool = defaultPool) {
    return (await readStatus(options, pool)).map((item) => [item.id, item.state]);
  }

  return {
    up: (options, pool = defaultPool) => pool.run(() => migrateUp(options)),
    down: (options, pool = defaultPool) => pool.run(() => migrateDown(options)),
    verify: (options, pool = defaultPool) => pool.run(() => verifyMigrations(options)),
    readStatus,
    readStates,
  };
}

// What the migrator has recorded, as a test compares it. "pool" is what createTestDb() and its open() return.
export function readAppliedRows(pool) {
  return pool.readRows('SELECT type, version, name, batch, is_dirty FROM _migrations ORDER BY type, version');
}

export async function readDirtyMarks(pool) {
  return (await readAppliedRows(pool)).map((row) => [row.name, row.is_dirty]);
}

// A session that holds a lock of the migrator on the database of a pool with nothing at work behind it: the lock of the
// database, as another migrator at work or one that hangs holds it, or under another prefix the lock of a running file,
// as a file whose client is gone leaves it. Resolves with the id of the session and with what ends it.
export async function holdMigratorLock(t, pool, prefix = LOCK_PREFIX) {
  const holder = await connectAdmin();

  t.after(() => holder.end());

  const [[{ id, taken }]] = await holder.query('SELECT CONNECTION_ID() AS id, GET_LOCK(?, 0) AS taken', [`${prefix}${pool.config.db.database}`]);

  assert.equal(taken, LOCK_GRANTED);

  return { id, end: () => holder.end() };
}

// The session a migrator at work on the database of a pool keeps its lock on, null when there is none.
export async function readMigratorLockHolder(pool) {
  const [{ holder }] = await pool.readRows('SELECT IS_USED_LOCK(CONCAT(:prefix, DATABASE())) AS holder', { prefix: LOCK_PREFIX });

  return holder;
}

// Ends that session, as a server or a proxy that drops an idle connection does: the lock goes with it, the
// migrator stays alive, and the server goes on with the file it was sent.
export async function loseMigratorLock(pool) {
  const holder = await readMigratorLockHolder(pool);

  assert.ok(Number.isInteger(holder), 'No migrator holds the lock of the database');
  await killSession(pool, holder);
  await waitFor(async () => (await readMigratorLockHolder(pool)) === null, 'the lock of the database to be free');
}

// Sorted here, as a test writes a list: the server puts an underscore after the letters.
export async function listTableNames(pool) {
  const rows = await pool.readRows('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()');

  return rows.map((row) => row.name).toSorted();
}

// "check" and "column" are cells of readStructure(). A check of a column that lists its values reads as
// "`status` collate utf8mb4_nopad_bin in ('pending',...)"; null for a check without a list, or no check.
export function readCheckedList(check) {
  const list = check && LIST_CHECK_REGEXP.exec(check.clause)?.[1];

  return list
    ? [...list.matchAll(QUOTED_VALUE_REGEXP)].map(([, value]) => value)
    : null;
}

// Sorted, as a test compares them with an enum.
export function readCheckedValues(check) {
  const values = readCheckedList(check);

  assert.ok(values, `No list of values in the check ${check?.clause}`);

  return values.toSorted();
}

export function readVarcharLength(column) {
  const length = VARCHAR_REGEXP.exec(column.type)?.[1];

  assert.ok(length, `The column is ${column.type}, not a varchar`);

  return Number(length);
}

export function assertFitsVarchar(values, column) {
  const length = readVarcharLength(column);

  values.forEach((value) => assert.ok(value.length <= length, `${value} does not fit varchar(${length})`));
}

// The first line of every run of the script that goes to a database: where it is going, by the config it was given.
export function describeTarget(label, config) {
  const {
    user, host, port, database,
  } = config.db;

  return `⏳ ${label} target: ${user}@${host}:${port}/${database} (APP_MODE=${config.app.mode})`;
}

// The databases "verify" has built through the pools of a test file and has not dropped.
export async function listReferenceNames(pool) {
  const rows = await pool.readRows(
    'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE :pattern',
    { pattern: toLikePattern(pool.config.db.migrationReferencePrefix) },
  );

  return rows.map((row) => row.name).toSorted();
}

// The statements a message of the migrator tells its reader to run by hand, as the message spells them:
// a test runs them and proves they do what the message says.
export function readStatementsByHand(message) {
  return message.match(BY_HAND_REGEXP) ?? [];
}

export function readKillStatement(message) {
  return message.match(KILL_REGEXP)?.[0] ?? null;
}

// What an entrypoint is refused with while migrations of its build are not applied or dirty; "ids" as 0001_users.
export function describePendingRefusal(ids) {
  return `The database is behind this build, not applied or dirty: ${ids.join(', ')}. Migrate it before the app starts (npm run migrate:up)`;
}

// What every command is refused with while a row is dirty. "checksum" is the one of the up file as it is at
// that moment; "note" is what follows when the file is no longer the text the row was marked with.
export function describeDirtyRefusal({
  type = 'migration', id, version, checksum, note = '',
}) {
  const key = `type = '${type}' AND version = ${version}`;

  return `The ${type} ${id} is dirty: a run of its up or its down file failed or was cut short after its row was marked, and how much the database holds of what ${id}.up.sql makes is not known. Look at the database, then say which it is. It holds nothing of that (the up file left nothing, or the rollback is complete): DELETE FROM _migrations WHERE ${key}. It holds all of it (the up file is complete, or the rollback changed nothing): UPDATE _migrations SET is_dirty = 0, checksum = '${checksum}' WHERE ${key}${note}`;
}

// The callbacks of a migrator command and what they were called with, in order: "wait", "start <file>",
// "finish <file>". The duration a file took is checked here, since no test can name it.
export function createMigrationEvents() {
  const events = [];

  function onFileFinish(fileName, durationMs) {
    if (!Number.isInteger(durationMs) || durationMs < 0) {
      throw new Error(`onFileFinish(fileName, durationMs) was given the duration ${durationMs}`);
    }

    events.push(`finish ${fileName}`);
  }

  return {
    events,
    hooks: {
      onLockWait: () => events.push('wait'),
      onFileStart: (fileName) => events.push(`start ${fileName}`),
      onFileFinish,
    },
  };
}

// In every spelling the script takes: "--direction=make" and "--direction make".
function readRunArgs(args) {
  const { values } = parseArgs({
    args,
    strict: false,
    options: { direction: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } },
  });

  return { directions: values.direction ?? [], isDryRun: Boolean(values['dry-run']) };
}

function isMakeForReal(args) {
  const { directions, isDryRun } = readRunArgs(args);

  return directions.includes(MIGRATION_DIRECTION.MAKE) && !isDryRun;
}

// The runs that open Redis, to bump the versions of the tables there: no other one reaches it.
function isChangingRun(args) {
  const { directions, isDryRun } = readRunArgs(args);

  return directions.some((direction) => CHANGING_DIRECTIONS.includes(direction)) && !isDryRun;
}

// The prefix of the keys a run of the script writes in Redis: the app keys what it keeps there by its database.
export function readScriptKeyPrefix(database) {
  return createRedisConfig(createTestEnv({ APP_DATABASE_NAME: database })).keyPrefix;
}

// The admin goes whatever the removal ends with: it would reconnect for ever and hold the test file open.
async function removeKeysAfter(t, prefix) {
  const admin = connectRedisAdmin();

  t.after(async () => {
    try {
      await removeKeys(admin, prefix);
    } finally {
      admin.disconnect();
    }
  });

  await admin.connect();
}

// The script as npm runs it. From the project root it would work on the developer's database and "make" would write
// into the repository, so: a test database in the .env and in "systemEnv" (a shell variable wins over the file),
// "make" as a dry run only; a run that may change the database has the Redis keys of its prefix removed after the test.
async function prepareMigrateProcess({
  t, env, args, systemEnv, signature,
}) {
  const database = systemEnv.APP_DATABASE_NAME ?? env.APP_DATABASE_NAME;

  if (![env.APP_DATABASE_NAME, database].every((name) => String(name).startsWith(DATABASE_PREFIX))) {
    throw new Error(`${signature} works on a database of the tests only: APP_DATABASE_NAME must start with ${DATABASE_PREFIX}`);
  }

  if (isMakeForReal(args)) {
    throw new Error(`${signature} runs --direction=make with --dry-run only: the files would be written into the repository`);
  }

  if (isChangingRun(args)) {
    await removeKeysAfter(t, readScriptKeyPrefix(database));
  }

  return { args, cwd: await createWorkDir(t, { ...TEST_ENV, ...readRedisEnv(), ...env }), env: systemEnv };
}

export async function runMigrateProcess(t, env, args, systemEnv = {}) {
  return runNode(MIGRATE, await prepareMigrateProcess({
    t, env, args, systemEnv, signature: 'runMigrateProcess(t, env, args)',
  }));
}

// The same script, running while the test acts on it: a stop, say, where NODE_OPTIONS of "systemEnv" preloads
// tests/fixture/stop-on-input.js.
export async function startMigrateProcess(t, env, args, systemEnv = {}) {
  return startNode(MIGRATE, await prepareMigrateProcess({
    t, env, args, systemEnv, signature: 'startMigrateProcess(t, env, args)',
  }));
}
