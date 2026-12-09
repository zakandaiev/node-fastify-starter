import { createRedisConfig } from '#config/redis.js';
import { listMigrations } from '#core/db/migration-file.js';
import {
  getMigrationStatus,
  migrateDown,
  migrateUp,
  verifyMigrations,
} from '#core/db/migrator.js';
import { readStructure } from '#core/db/structure.js';
import { MIGRATION_DIRECTION } from '#enums/migration-direction.js';
import { MIGRATION_TYPE } from '#enums/migration-type.js';
import { TABLE } from '#enums/table.js';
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
const UNIQUE_INDEX_PREFIX = 'uq_';
const INDEX_PART_SEPARATOR = ', ';
const INDEX_COLUMN_REGEXP = /^\w+/;

export const REPOSITORY_MIGRATIONS = Object.freeze((await listMigrations()).map(({ id }) => id));
export const REPOSITORY_SEEDS = Object.freeze((await listMigrations({ type: MIGRATION_TYPE.SEED })).map(({ id }) => id));

export const REPOSITORY_TABLES = Object.freeze(Object.values(TABLE));

export const MIGRATION_TEXT = Object.freeze({
  NAMES_NO_DATABASE: 'a migration file works in the database it is applied to and never names one',
  TABLE_HELD: 'Lock wait timeout exceeded; try restarting transaction: another session holds what the statement waited for, an open transaction on its table most likely',
  REWRITTEN_NOTE: '. The up file is not the text the row was marked with: the UPDATE records the file as it is now; without "checksum" in it the row keeps the text it has, and the migration reads as changed',
});

export function describeQualifiedName(found) {
  return `the name of the database in front of a table (${found}; a table or an alias of that name reads the same and needs another alias)`;
}

export async function writeMigrationFiles(directory, files) {
  await Promise.all(Object.entries(files).map(async ([name, sql]) => {
    const path = nodePath.join(directory, name);

    await mkdir(nodePath.dirname(path), { recursive: true });
    await writeFile(path, sql);
  }));
}

export async function removeMigrationFiles(directory, names) {
  await Promise.all(names.map((name) => rm(nodePath.join(directory, name))));
}

export async function createMigrationDir(t, files = {}) {
  const directory = await createWorkDir(t);

  await writeMigrationFiles(directory, files);

  return directory;
}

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

export function readAppliedRows(pool) {
  return pool.readRows('SELECT type, version, name, batch, is_dirty FROM _migrations ORDER BY type, version');
}

export async function readDirtyMarks(pool) {
  return (await readAppliedRows(pool)).map((row) => [row.name, row.is_dirty]);
}

export async function holdMigratorLock(t, pool, prefix = LOCK_PREFIX) {
  const holder = await connectAdmin();

  t.after(() => holder.end());

  const [[{ id, taken }]] = await holder.query('SELECT CONNECTION_ID() AS id, GET_LOCK(?, 0) AS taken', [`${prefix}${pool.config.db.database}`]);

  assert.equal(taken, LOCK_GRANTED);

  return { id, end: () => holder.end() };
}

export async function readMigratorLockHolder(pool) {
  const [{ holder }] = await pool.readRows('SELECT IS_USED_LOCK(CONCAT(:prefix, DATABASE())) AS holder', { prefix: LOCK_PREFIX });

  return holder;
}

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

export async function readTableStructure(pool, table) {
  const { tables } = await pool.run(() => readStructure(pool.name));

  assert.ok(Object.hasOwn(tables, table), `The database has no table ${table}`);

  return tables[table];
}

// The server spells a check of a column that lists its values as "`status` collate utf8mb4_nopad_bin in ('pending',...)".
export function readCheckedList(check) {
  const list = check && LIST_CHECK_REGEXP.exec(check.clause)?.[1];

  return list
    ? [...list.matchAll(QUOTED_VALUE_REGEXP)].map(([, value]) => value)
    : null;
}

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

export function readTextCollations({ columns }) {
  return Object.fromEntries(Object.entries(columns)
    .filter(([, cells]) => cells.collation !== null)
    .map(([column, cells]) => [column, cells.collation]));
}

export function readIndexColumns(columns) {
  return columns.split(INDEX_PART_SEPARATOR).map((part) => INDEX_COLUMN_REGEXP.exec(part)[0]);
}

export function findIndexTable(tables, index) {
  return Object.keys(tables).find((table) => index.startsWith(`${UNIQUE_INDEX_PREFIX}${table}_`) && Object.hasOwn(tables[table].indexes, index));
}

export function describeTarget(label, config) {
  const {
    user, host, port, database,
  } = config.db;

  return `⏳ ${label} target: ${user}@${host}:${port}/${database} (APP_MODE=${config.app.mode})`;
}

export async function listReferenceNames(pool) {
  const rows = await pool.readRows(
    'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE :pattern',
    { pattern: toLikePattern(pool.config.db.migrationReferencePrefix) },
  );

  return rows.map((row) => row.name).toSorted();
}

export function readStatementsByHand(message) {
  return message.match(BY_HAND_REGEXP) ?? [];
}

export function readKillStatement(message) {
  return message.match(KILL_REGEXP)?.[0] ?? null;
}

export function describePendingRefusal(ids) {
  return `The database is behind this build, not applied or dirty: ${ids.join(', ')}. Migrate it before the app starts (npm run migrate:up)`;
}

export function describeDirtyRefusal({
  type = 'migration', id, version, checksum, note = '',
}) {
  const key = `type = '${type}' AND version = ${version}`;

  return `The ${type} ${id} is dirty: a run of its up or its down file failed or was cut short after its row was marked, and how much the database holds of what ${id}.up.sql makes is not known. Look at the database, then say which it is. It holds nothing of that (the up file left nothing, or the rollback is complete): DELETE FROM _migrations WHERE ${key}. It holds all of it (the up file is complete, or the rollback changed nothing): UPDATE _migrations SET is_dirty = 0, checksum = '${checksum}' WHERE ${key}${note}`;
}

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

function isChangingRun(args) {
  const { directions, isDryRun } = readRunArgs(args);

  return directions.some((direction) => CHANGING_DIRECTIONS.includes(direction)) && !isDryRun;
}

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

// From the project root the script would work on the developer's database and "make" would write into the repository.
// A shell variable wins over the .env.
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

export async function startMigrateProcess(t, env, args, systemEnv = {}) {
  return startNode(MIGRATE, await prepareMigrateProcess({
    t, env, args, systemEnv, signature: 'startMigrateProcess(t, env, args)',
  }));
}
