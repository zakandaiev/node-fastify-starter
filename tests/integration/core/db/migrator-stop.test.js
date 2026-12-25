import { migrateFresh } from '#core/db/migrator.js';
import { rejectionOf, timeIt, waitFor } from '#root/tests/helper/async.js';
import {
  createShortStatements,
  createTestDb,
  findSleepingSessionId,
  waitForBlockedSessions,
  waitForFirstRow,
} from '#root/tests/helper/db.js';
import {
  bindMigrator,
  createMigrationDir,
  createMigrationEvents,
  describeDirtyRefusal,
  holdMigratorLock,
  listReferenceNames,
  listTableNames,
  readDirtyMarks,
  readMigratorLockHolder,
  writeMigrationFiles,
} from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

const SEED = 'seed';
const DEV = Object.freeze({ APP_MODE: 'dev' });

const LOCK_WAIT_STATE = 'User lock';

const SLEEP_MARK = 'awaits_the_signal';
const SLEEP_SQL = `SELECT SLEEP(60) AS ${SLEEP_MARK}`;
const HANG_TIMEOUT_MS = 10000;

const PROMPT_MS = 2000;

const STOPPED_STATEMENT = 'statement 2 failed: Query execution was interrupted';

const USERS = Object.freeze({
  '0001_users.up.sql': 'CREATE TABLE users (id INT PRIMARY KEY);\n',
  '0001_users.down.sql': 'DROP TABLE users;\n',
});
const LATER = Object.freeze({
  '0003_later.up.sql': 'CREATE TABLE later (id INT PRIMARY KEY);\n',
  '0003_later.down.sql': 'DROP TABLE later;\n',
});

const FILLED = Object.freeze({
  '0002_filled.up.sql': `INSERT INTO users (id) VALUES (1);\n${SLEEP_SQL};\nINSERT INTO users (id) VALUES (2);\n`,
  '0002_filled.down.sql': `DELETE FROM users WHERE id = 1;\n${SLEEP_SQL};\nDELETE FROM users WHERE id = 2;\n`,
});
const FILLED_AT_ONCE = Object.freeze({
  '0002_filled.up.sql': 'INSERT INTO users (id) VALUES (1), (2);\n',
  '0002_filled.down.sql': FILLED['0002_filled.down.sql'],
});

const HELD_SQL = `CREATE TABLE held (id INT PRIMARY KEY);\n${SLEEP_SQL};\nINSERT INTO held (id) VALUES (1);\n`;
const HELD = Object.freeze({ '0002_held.up.sql': HELD_SQL });

const SLOW_SQL = 'CREATE TABLE slow (id INT PRIMARY KEY);\n';

const UNDONE_STOPS = 8;
const COMMITTED_STOPS = 3;
const SERIES_TIMEOUT_MS = 30000;

const SHORT_SEED = Object.freeze({ 'seed/0001_short.up.sql': createShortStatements('users') });
const SHORT_AFTER_DDL = Object.freeze({
  '0002_short.up.sql': `CREATE TABLE extras (id INT PRIMARY KEY);\n${createShortStatements('users')}`,
});
const STOPPED_REGEXP = /^Stopped by a signal: \d+_short\.up\.sql: statement (\d+) failed: Query execution was interrupted; (.+)$/;

const testDb = await createTestDb();
const FRESH_DROP = `DROP DATABASE \`${testDb.name}\``;

const {
  up, down, verify, readStates,
} = bindMigrator(testDb);

async function catchAsleep(t, running, database = testDb.name) {
  t.after(() => Promise.allSettled([running]));

  const sessionId = await Promise.race([findSleepingSessionId(testDb, SLEEP_MARK, database), running]);

  assert.ok(Number.isInteger(sessionId), 'The run has ended before the test caught it asleep');

  return sessionId;
}

function abortAndWait(controller, running) {
  return timeIt(() => {
    controller.abort();

    return rejectionOf(running);
  });
}

// The caught session only: other test files sleep under the same mark, and their polls carry it in their own text.
async function isStillAsleep(sessionId) {
  const rows = await testDb.readRows(
    'SELECT id FROM information_schema.processlist WHERE id = :id AND info LIKE :pattern AND id <> CONNECTION_ID()',
    { id: sessionId, pattern: `%${SLEEP_MARK}%` },
  );

  return rows.length > 0;
}

async function readUserIds() {
  const rows = await testDb.readRows('SELECT id FROM users ORDER BY id');

  return rows.map((row) => row.id);
}

async function stopMidway(t, options) {
  const controller = new AbortController();
  const running = up({ ...options, signal: controller.signal });

  t.after(() => {
    controller.abort();

    return Promise.allSettled([running]);
  });
  await waitForFirstRow(testDb, 'users');

  const { result: error } = await abortAndWait(controller, running);
  const [, statementNumber, outcome] = STOPPED_REGEXP.exec(error.message) ?? [null, null, error.message];

  return {
    statementNumber: Number(statementNumber),
    outcome,
    ids: await readUserIds(),
    states: await readStates(options),
  };
}

async function readLockWaiterIds() {
  const rows = await testDb.readRows(
    'SELECT id FROM information_schema.processlist WHERE db = :database AND state = :state AND id <> CONNECTION_ID()',
    { database: testDb.name, state: LOCK_WAIT_STATE },
  );

  return rows.map((row) => row.id);
}

describe('migrator: a signal', { skip: testDb.skip }, () => {
  beforeEach(() => testDb.reset());

  test('stops a file of plain writes on the server at once: the statement leaves the server, nothing of the file stays, its mark is taken back and no file after it runs', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...FILLED, ...LATER });
    const controller = new AbortController();
    const { events, hooks } = createMigrationEvents();
    const running = up({ directory, signal: controller.signal, ...hooks });
    const sessionId = await catchAsleep(t, running);
    const { result: error } = await abortAndWait(controller, running);

    assert.equal(error.message, `Stopped by a signal: 0002_filled.up.sql: ${STOPPED_STATEMENT}; nothing of the file was applied`);
    assert.equal(await isStillAsleep(sessionId), false);
    assert.deepEqual(events, ['start 0001_users.up.sql', 'finish 0001_users.up.sql', 'start 0002_filled.up.sql']);
    assert.deepEqual(await readUserIds(), []);
    assert.deepEqual(await readStates({ directory }), [['0001_users', 'applied'], ['0002_filled', 'pending'], ['0003_later', 'pending']]);
    assert.deepEqual(await listTableNames(testDb), ['_migrations', 'users']);
  });

  test('leaves the row of a file dirty when the signal stops it after its DDL has committed, and the next run is refused', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...HELD, ...LATER });
    const controller = new AbortController();
    const running = up({ directory, signal: controller.signal });
    const sessionId = await catchAsleep(t, running);
    const { result: error } = await abortAndWait(controller, running);

    assert.equal(error.message, `Stopped by a signal: 0002_held.up.sql: ${STOPPED_STATEMENT}; the migration is left dirty`);
    assert.equal(await isStillAsleep(sessionId), false);
    assert.deepEqual(await readDirtyMarks(testDb), [['users', false], ['held', true]]);
    assert.deepEqual(await listTableNames(testDb), ['_migrations', 'held', 'users']);
    assert.deepEqual(await testDb.readRows('SELECT id FROM held'), []);
    await assert.rejects(up({ directory }), {
      message: describeDirtyRefusal({ id: '0002_held', version: 2, checksum: sha256(HELD_SQL) }),
    });
  });

  test('takes back a seed of many short writes wherever the signal finds it: every run ends, nothing of the file is there, and the next run starts it anew', { timeout: SERIES_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...SHORT_SEED });

    await up({ directory });

    const stops = await mapSeries(Array(UNDONE_STOPS).fill({ directory, type: SEED }), (options) => stopMidway(t, options));

    stops.forEach(({ outcome, ids, states }) => {
      assert.equal(outcome, 'nothing of the file was applied');
      assert.deepEqual(ids, []);
      assert.deepEqual(states, [['0001_short', 'pending']]);
    });
  });

  test('leaves such a file dirty when its DDL has committed before, and names the first statement that has not run: each write before it is there', { timeout: SERIES_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...SHORT_AFTER_DDL });
    const stops = await mapSeries(Array(COMMITTED_STOPS).fill({ directory }), async (options) => {
      await testDb.reset();
      await up({ ...options, names: ['users'] });

      return stopMidway(t, options);
    });

    stops.forEach(({
      statementNumber, outcome, ids, states,
    }) => {
      assert.equal(outcome, 'the migration is left dirty');
      assert.equal(statementNumber, ids.length + 2);
      assert.equal(ids.at(-1), ids.length);
      assert.deepEqual(states, [['0001_users', 'applied'], ['0002_short', 'dirty']]);
    });
  });

  test('stops a rollback the same way: the down file is undone on the server, and its row is applied again', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...FILLED_AT_ONCE });
    const controller = new AbortController();

    await up({ directory });

    const running = down({ directory, signal: controller.signal });
    const sessionId = await catchAsleep(t, running);
    const { result: error } = await abortAndWait(controller, running);

    assert.equal(error.message, `Stopped by a signal: 0002_filled.down.sql: ${STOPPED_STATEMENT}; nothing of the file was applied`);
    assert.equal(await isStillAsleep(sessionId), false);
    assert.deepEqual(await readUserIds(), [1, 2]);
    assert.deepEqual(await readStates({ directory }), [['0001_users', 'applied'], ['0002_filled', 'applied']]);
  });

  test('starts no file after the signal: a run stopped between two files names the first one it did not run', async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, ...LATER });
    const controller = new AbortController();
    const { events, hooks } = createMigrationEvents();

    function stopAfterUsers(fileName, durationMs) {
      hooks.onFileFinish(fileName, durationMs);
      controller.abort();
    }

    await assert.rejects(up({
      directory,
      signal: controller.signal,
      ...hooks,
      onFileFinish: stopAfterUsers,
    }), { message: 'Stopped by a signal before 0003_later.up.sql: neither it nor a file after it was run' });
    assert.deepEqual(events, ['start 0001_users.up.sql', 'finish 0001_users.up.sql']);
    assert.deepEqual(await readStates({ directory }), [['0001_users', 'applied'], ['0003_later', 'pending']]);
  });

  test('runs nothing for a signal that has aborted before the call: no lock, no table, no file, whatever the command', async (t) => {
    const directory = await createMigrationDir(t, USERS);
    const dev = testDb.open({ env: DEV }, t);
    const { events, hooks } = createMigrationEvents();
    const options = { directory, signal: AbortSignal.abort(), ...hooks };
    const errors = await Promise.all([
      rejectionOf(up(options)),
      rejectionOf(down(options)),
      rejectionOf(verify(options)),
      rejectionOf(dev.run(() => migrateFresh(options))),
    ]);

    assert.deepEqual(errors.map((error) => error.message), Array(errors.length).fill('Stopped by a signal: nothing was run'));
    assert.deepEqual(events, []);
    assert.deepEqual(await listTableNames(testDb), []);
  });

  test('cuts the wait for the lock of the database at once: the run ends, the other migrator keeps its lock and nothing runs', async (t) => {
    const directory = await createMigrationDir(t, USERS);
    const { id: holder } = await holdMigratorLock(t, testDb);
    const controller = new AbortController();
    const { events, hooks } = createMigrationEvents();
    const running = up({ directory, signal: controller.signal, ...hooks });

    t.after(() => Promise.allSettled([running]));
    await waitFor(() => events.includes('wait'), 'the run to tell of its wait');

    await waitFor(async () => (await readLockWaiterIds()).length === 1, 'the run to wait for the lock on the server');

    const { result: error, durationMs } = await abortAndWait(controller, running);

    assert.equal(error.message, `Stopped by a signal while it waited for the lock of the database "${testDb.name}": nothing was run`);
    assert.ok(durationMs < PROMPT_MS, `${Math.round(durationMs)} ms`);
    assert.ok(PROMPT_MS < convertStringToMs(testDb.config.db.migrationLockTimeout));
    assert.deepEqual(await readLockWaiterIds(), []);
    assert.equal(await readMigratorLockHolder(testDb), holder);
    assert.deepEqual(events, ['wait']);
    assert.deepEqual(await listTableNames(testDb), []);
  });

  test('stops "verify" in the file it builds its reference with, and drops the reference as after any failure', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, { ...USERS, '0002_slow.up.sql': SLOW_SQL });
    const controller = new AbortController();

    await up({ directory });
    await writeMigrationFiles(directory, { '0002_slow.up.sql': `${SLOW_SQL}${SLEEP_SQL};\n` });

    const running = verify({ directory, signal: controller.signal });
    const [reference] = await waitFor(async () => {
      const names = await listReferenceNames(testDb);

      return names.length > 0 && names;
    }, 'the reference database of "verify"');

    const sessionId = await catchAsleep(t, running, reference);
    const { result: error } = await abortAndWait(controller, running);

    assert.equal(error.message, `While building the reference database: Stopped by a signal: 0002_slow.up.sql: ${STOPPED_STATEMENT}`);
    assert.equal(await isStillAsleep(sessionId), false);
    assert.deepEqual(await listReferenceNames(testDb), []);
  });

  test('stops "fresh" after its last check and before its drop is sent: nothing is dropped, and no words tell to put the database back', async (t) => {
    const directory = await createMigrationDir(t, USERS);
    const dev = testDb.open({ env: DEV }, t);
    const controller = new AbortController();
    const { events, hooks } = createMigrationEvents();

    function stopAtStart(fileName) {
      hooks.onFileStart(fileName);
      controller.abort();
    }

    await up({ directory });

    const error = await rejectionOf(dev.run(() => migrateFresh({
      directory,
      signal: controller.signal,
      ...hooks,
      onFileStart: stopAtStart,
    })));

    assert.equal(error.message, `Stopped by a signal: ${FRESH_DROP}: failed: ${controller.signal.reason.message}; nothing of the file was applied`);
    assert.deepEqual(events, [`start ${FRESH_DROP}`]);
    assert.deepEqual(await readStates({ directory }), [['0001_users', 'applied']]);
    assert.deepEqual(await listTableNames(testDb), ['_migrations', 'users']);
  });

  test('keeps the words about putting the database back for a drop the signal has stopped on the server', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const directory = await createMigrationDir(t, USERS);
    const dev = testDb.open({ env: DEV }, t);
    const controller = new AbortController();
    const putBack = `CREATE DATABASE \`${testDb.name}\` CHARACTER SET 'utf8mb4' COLLATE 'utf8mb4_bin' COMMENT ''`;

    await up({ directory });
    await testDb.holdTable(t, 'users');

    const running = dev.run(() => migrateFresh({ directory, signal: controller.signal }));

    t.after(() => Promise.allSettled([running]));
    await Promise.race([waitForBlockedSessions(testDb, FRESH_DROP, 1), running]);

    const { result: error } = await abortAndWait(controller, running);

    assert.equal(error.message, `Stopped by a signal: ${FRESH_DROP}: ${STOPPED_STATEMENT}. If the database is gone, put it back: ${putBack}`);
  });
});
