import { createContext, runInContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createLogger } from '#core/logger/index.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { buildTestApp } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { getServiceSkip, reportSkip } from '#root/tests/helper/service.js';
import { isStaleId } from '#root/tests/helper/stale.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import { randomToken } from '#utils/random.js';
import { createConnection } from 'mysql2/promise';
import assert from 'node:assert/strict';
import { after } from 'node:test';

export const DATABASE_PREFIX = 'nfs_test_';
const ID_LENGTH = 36;

// The name of a database holds 64 characters and "verify" puts a UUID after its prefix, so the prefix of
// a test file carries the last group of the name of its database, not the whole of it.
const REFERENCE_ID_LENGTH = 12;
const DATABASE_ENV_KEYS = Object.freeze([
  'APP_DATABASE_HOST',
  'APP_DATABASE_PORT',
  'APP_DATABASE_NAME',
  'APP_DATABASE_USER',
  'APP_DATABASE_PASSWORD',
]);
const LOOPBACK = '127.0.0.1';
export const ACCOUNT_HOST = '%';

export const REFUSED_CONNECTION_CODE = 'ECONNREFUSED';

// Few on purpose: the files of the tests share the connections of one server.
export const SMALL_POOL = Object.freeze({ connectionLimit: 2 });

export const RETRY_MESSAGE = 'Database transaction is run again after a lock conflict';

const BLOCKED_MS = 100;

const SESSIONS_SQL = `
  SELECT id
  FROM information_schema.processlist
  WHERE db = :database AND info LIKE :pattern AND (:state IS NULL OR state = :state)
    AND (:blockedMs IS NULL OR time_ms > :blockedMs) AND id <> CONNECTION_ID()
`;

const GATE_PREFIX = 'nfs-test-gate:';
const GATE_WAIT_SECONDS = 10;
const LOCK_WAIT_STATE = 'User lock';
const SLEEP_STATE = 'User sleep';

const SHORT_STATEMENT_COUNT = 10000;

// A database that a session still holds locked is left for the next run instead of being waited for:
// the server would wait a day.
const DROP_LOCK_WAIT_SECONDS = 5;

const SKIPPED_TEST_NAME = 'integration tests on MariaDB';

export function createDatabaseName(id = uuidv7()) {
  return `${DATABASE_PREFIX}${id.replaceAll('-', '_')}`;
}

function listStalePrefixes() {
  return [DATABASE_PREFIX, createTestConfig().db.migrationReferencePrefix];
}

export function toLikePattern(prefix) {
  return `${prefix.replaceAll('_', '\\_')}%`;
}

export function readDatabaseId(name) {
  return name.startsWith(DATABASE_PREFIX) && name.length >= DATABASE_PREFIX.length + ID_LENGTH
    ? name.slice(-ID_LENGTH).replaceAll('_', '-')
    : null;
}

function isStale(name) {
  return listStalePrefixes().some((prefix) => name.startsWith(prefix))
    && isStaleId(name.slice(-ID_LENGTH).replaceAll('_', '-'));
}

export function connectAdmin(env = createTestEnv()) {
  return createConnection({
    host: env.APP_DATABASE_HOST,
    port: env.APP_DATABASE_PORT,
    user: env.APP_DATABASE_USER,
    password: env.APP_DATABASE_PASSWORD,
  });
}

async function withAdmin(env, fn) {
  const connection = await connectAdmin(env);

  try {
    await connection.query(`SET SESSION lock_wait_timeout = ${DROP_LOCK_WAIT_SECONDS}`);

    return await fn(connection);
  } finally {
    await connection.end();
  }
}

function dropDatabase(connection, name) {
  return connection.query(`DROP DATABASE IF EXISTS \`${name}\``);
}

// With the checks of foreign keys off: a table that another database refers to is not dropped otherwise.
async function dropDatabases(connection, names) {
  await connection.query('SET SESSION foreign_key_checks = 0');

  return Promise.allSettled(names.map((name) => dropDatabase(connection, name)));
}

async function listStale(connection, sql) {
  const results = await Promise.all(listStalePrefixes().map((prefix) => connection.query(sql, [toLikePattern(prefix)])));

  return results.flatMap(([rows]) => rows.map((row) => row.name)).filter((name) => isStale(name));
}

export async function dropStaleDatabases(connection) {
  const stale = await listStale(connection, 'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?');
  const results = await Promise.allSettled(stale.map((name) => dropDatabase(connection, name)));

  return stale.filter((name, index) => results[index].status === 'fulfilled');
}

function dropAccount(connection, user) {
  return connection.query('DROP USER IF EXISTS ?@?', [user, ACCOUNT_HOST]);
}

export async function dropStaleAccounts(connection) {
  const stale = await listStale(connection, 'SELECT user AS name FROM mysql.global_priv WHERE user LIKE ?');
  const results = await Promise.allSettled(stale.map((user) => dropAccount(connection, user)));

  return stale.filter((user, index) => results[index].status === 'fulfilled');
}

// In a pattern "_" and "%" stand for any characters unless escaped.
async function createAccount(env, patterns, limit) {
  const account = { APP_DATABASE_USER: createDatabaseName(), APP_DATABASE_PASSWORD: randomToken() };
  const limitClause = limit
    ? ` WITH ${limit}`
    : '';

  await withAdmin(env, async (connection) => {
    await connection.query(
      `CREATE USER ?@? IDENTIFIED BY ?${limitClause}`,
      [account.APP_DATABASE_USER, ACCOUNT_HOST, account.APP_DATABASE_PASSWORD],
    );
    await Promise.all(patterns.map((pattern) => connection.query(
      `GRANT ALL PRIVILEGES ON \`${pattern}\`.* TO ?@?`,
      [account.APP_DATABASE_USER, ACCOUNT_HOST],
    )));
  });

  return account;
}

async function countSessions(pool, ids) {
  const [{ total }] = await pool.readRows('SELECT COUNT(*) AS total FROM information_schema.processlist WHERE id IN (:ids)', { ids });

  return total;
}

export async function countSessionsLeft(pool, ids, checks) {
  try {
    await waitFor(async () => (await countSessions(pool, ids)) === 0, 'the sessions to leave the server', checks);

    return 0;
  } catch {
    return countSessions(pool, ids);
  }
}

function findSessions(pool, {
  mark,
  count = 1,
  database = pool.config.db.database,
  state = null,
  blockedMs = null,
}, what) {
  return waitFor(async () => {
    const sessions = await pool.readRows(SESSIONS_SQL, {
      database,
      pattern: `%${mark}%`,
      state,
      blockedMs,
    });

    return sessions.length >= count && sessions.map((session) => session.id);
  }, what);
}

async function findSession(pool, criteria, what) {
  const [id] = await findSessions(pool, criteria, what);

  return id;
}

export function findSessionId(pool, mark, database) {
  return findSession(pool, { mark, database }, `a session that runs "${mark}"`);
}

// "mark" must be in no other SLEEP() of its script: the server lists the whole rest of a script against its session
// before it has reached the statement, so the session is told by its state. Unlike a gate, KILL QUERY fails a SELECT
// that sleeps, and the rest of its script is not run.
export function findSleepingSessionId(pool, mark, database) {
  return findSession(pool, { mark, database, state: SLEEP_STATE }, `a session to sleep in "${mark}"`);
}

export function waitForBlockedSessions(pool, mark, count, { blockedMs = BLOCKED_MS, database } = {}) {
  return findSessions(pool, {
    mark,
    count,
    database,
    blockedMs,
  }, `${count} sessions to wait in a statement with "${mark}"`);
}

// Sleeps in a condition: a kill that comes before the wait of "SELECT SLEEP(60)" ends it with a row and no error, and a
// KILL of one sleeping session may keep every other SLEEP() of the server from its wait for 2 seconds.
export function createSleep(mark = 'slept') {
  return `SELECT seq AS ${mark} FROM seq_1_to_2 WHERE SLEEP(60) = 0`;
}

export function createShortStatements(table) {
  const inserts = Array.from({ length: SHORT_STATEMENT_COUNT }, (unused, index) => `INSERT INTO ${table} (id) VALUES (${index + 1});\n`);

  return `${inserts.join('')}${createSleep()};\n`;
}

// Committed or not: a script writes inside its transaction.
export function waitForFirstRow(pool, table) {
  return waitFor(() => pool.run(() => withTransaction(async () => {
    const { rows } = await pool.db.query(`SELECT id FROM ${table} LIMIT 1`);

    return rows.length > 0;
  }, { isolation: ISOLATION_LEVEL.READ_UNCOMMITTED })), `the first row of "${table}"`);
}

export function killSession(pool, id, { isQueryOnly = false } = {}) {
  return pool.readRows(`KILL ${isQueryOnly ? 'QUERY ' : ''}${Number(id)}`);
}

const PACKET_LENGTH_BYTES = 3;
const COMMAND_SEQUENCE = 0;
const COM_QUERY = 0x03;

// mysql2 writes a packet at once, and the next command only after the answer: a relay of the tests reads a statement
// as one chunk.
function toQueryPacket(sql) {
  const payload = Buffer.from([COM_QUERY, ...Buffer.from(sql)]);
  const header = Buffer.alloc(PACKET_LENGTH_BYTES + 1);

  header.writeUIntLE(payload.length, 0, PACKET_LENGTH_BYTES);
  header.writeUInt8(COMMAND_SEQUENCE, PACKET_LENGTH_BYTES);

  return Buffer.concat([header, payload]);
}

const COMMIT_PACKET = toQueryPacket('COMMIT');

export function isCommitPacket(bytes) {
  return COMMIT_PACKET.equals(bytes);
}

function toReferencePrefix(name) {
  return `${DATABASE_PREFIX}${name.slice(-REFERENCE_ID_LENGTH)}_`;
}

function withDatabase(sections, name) {
  return {
    ...sections,
    env: { ...sections.env, APP_DATABASE_NAME: name },
    db: { migrationReferencePrefix: toReferencePrefix(name), ...sections.db },
  };
}

function openPool(config) {
  const db = createDb(config.db);
  const context = createContext({ config, log: createLogger(config.logger), db });

  function run(fn) {
    return runInContext(context, fn);
  }

  async function readRows(sql, binding) {
    const { rows } = await run(() => db.query(sql, binding));

    return rows;
  }

  return {
    config,
    db,
    context,
    run,
    readRows,
  };
}

export async function createDownEnv() {
  return { APP_DATABASE_HOST: LOOPBACK, APP_DATABASE_PORT: String(await getFreePort()) };
}

export async function createDownDb(t, sections = {}) {
  const down = openPool(createTestConfig({ ...sections, env: { ...sections.env, ...(await createDownEnv()) } }));

  // A connection that is still being opened fails the close, and after a hook that rejects node:test runs no other.
  t.after(() => Promise.allSettled([down.db.close()]));

  return down;
}

export function toStubResult(rows, affectedRows = rows.length) {
  const names = rows.length
    ? Object.keys(rows[0])
    : [];

  return { rows, fields: names.map((name) => ({ name })), affectedRows };
}

export function createStubDb(query) {
  const driver = {
    withConnection: async (fn) => fn({}),
    begin: async () => true,
    commit: async () => true,
    rollback: async () => true,
    destroy: () => true,
    quoteName: (name) => `\`${name}\``,
  };

  return { driver, query };
}

function createEmptyDatabase(connection, name) {
  return connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
}

async function createDatabase(env, name) {
  await withAdmin(env, async (connection) => {
    await dropStaleDatabases(connection);
    await dropStaleAccounts(connection);
    await createEmptyDatabase(connection, name);
  });
}

// The pools stay: a session keeps its default database through a drop and a create of the same name.
async function resetDatabase(env, name) {
  await withAdmin(env, async (connection) => {
    await dropDatabase(connection, name);
    await createEmptyDatabase(connection, name);
  });
}

// The pools first: a pool that is left open keeps the process of the test file alive after its last test.
async function removeDatabase(env, name, { pools, neighbours }) {
  await Promise.allSettled(pools.map((db) => db.close()));
  await withAdmin(env, async (connection) => {
    const [references] = await connection.query(
      'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?',
      [toLikePattern(toReferencePrefix(name))],
    );

    await dropDatabases(connection, [...references.map((reference) => reference.name), ...neighbours, name]);
  });
}

// A waiter gives the lock back at once, so that every waiter passes when the gate opens. KILL QUERY lets a waiter pass
// too: GET_LOCK answers NULL, no error.
export async function createGate(t) {
  const name = `${GATE_PREFIX}${uuidv7()}`;
  const keeper = await connectAdmin();
  let isOpen = false;

  async function open() {
    if (isOpen) {
      return false;
    }

    isOpen = true;
    await keeper.end();

    return true;
  }

  // Told by its state, not by the text alone: the server lists the whole rest of a script against its session before
  // it has reached the statement.
  function findWaiter(pool, database) {
    return findSession(pool, { mark: name, database, state: LOCK_WAIT_STATE }, `a session to wait at the gate ${name}`);
  }

  t.after(open);
  await keeper.query('SELECT GET_LOCK(?, 0)', [name]);

  return {
    name,
    statement: `DO GET_LOCK('${name}', ${GATE_WAIT_SECONDS}), RELEASE_LOCK('${name}')`,
    open,
    findWaiter,
  };
}

// The end of the test waits for the run, so that nothing of it writes into the next test.
export async function waitAtGate(t, pool, { gate, running, database }) {
  t.after(() => Promise.allSettled([running]));

  const sessionId = await Promise.race([gate.findWaiter(pool, database), running]);

  assert.ok(Number.isInteger(sessionId), 'The run has ended before the test caught it at the gate');

  return sessionId;
}

function openOnDatabase(scope, overrides = {}, t = null) {
  const opened = openPool(createTestConfig(withDatabase(overrides, scope.name)));

  scope.pools.push(opened.db);
  t?.after(() => opened.db.close());

  return opened;
}

async function buildAppOnDatabase(scope, overrides = {}) {
  const fastify = await buildTestApp(withDatabase(overrides, scope.name));

  scope.pools.push(fastify.db);

  return fastify;
}

async function createOwner(scope, t, extraPatterns = [], { limit } = {}) {
  const account = await createAccount(scope.env, [scope.name.replaceAll('_', '\\_'), ...extraPatterns], limit);

  t.after(() => withAdmin(scope.env, (connection) => dropAccount(connection, account.APP_DATABASE_USER)));

  return account;
}

function runAsAdmin(scope, sql, values) {
  return withAdmin(scope.env, async (connection) => {
    const [rows] = await connection.query(sql, values);

    return rows;
  });
}

// Not through a pool: a session keeps the collation of the database it stands in through reset(), and a table
// it creates or a database it alters in a later test would get that collation back.
function alterDatabase(scope, clause, values) {
  return runAsAdmin(scope, `ALTER DATABASE \`${scope.name}\` ${clause}`, values);
}

async function holdTable(scope, t, table) {
  const reader = await connectAdmin(scope.env);

  t.after(() => reader.end());
  await reader.query('BEGIN');
  await reader.query(`SELECT * FROM \`${scope.name}\`.\`${table}\``);

  return reader;
}

// Open it before the app: the hooks of a test run in the order they were made, and an app does not close while a
// statement of it waits.
async function openKeeper(scope, t) {
  const connection = await connectAdmin(scope.env);

  t.after(() => connection.end());
  await connection.query(`USE \`${scope.name}\``);

  async function holdRow(table, id) {
    await connection.query('BEGIN');
    await connection.query(`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
  }

  function lockTables(tables, mode) {
    return connection.query(`LOCK TABLES ${tables.map((table) => `${table} ${mode}`).join(', ')}`);
  }

  async function release() {
    await connection.query('ROLLBACK');
    await connection.query('UNLOCK TABLES');
  }

  return {
    query: connection.query.bind(connection),
    holdRow,
    lockTables,
    release,
  };
}

async function createNeighbour(scope, t = null) {
  const neighbour = createDatabaseName();

  await withAdmin(scope.env, (connection) => createEmptyDatabase(connection, neighbour));

  if (t) {
    t.after(() => withAdmin(scope.env, (connection) => dropDatabases(connection, [neighbour])));
  } else {
    scope.neighbours.push(neighbour);
  }

  return neighbour;
}

// At the top level of a test file only. Without MariaDB it returns only "skip", the reason for describe(name, { skip }).
export async function createTestDb() {
  const skip = await getServiceSkip(['mariadb']);

  if (skip) {
    return { skip: reportSkip(SKIPPED_TEST_NAME, skip) };
  }

  const name = createDatabaseName();
  const env = createTestEnv({ APP_DATABASE_NAME: name });
  const scope = {
    env, name, pools: [], neighbours: [],
  };

  await createDatabase(env, name);
  after(() => removeDatabase(env, name, scope));

  return {
    skip: false,
    name,
    env: pick(env, DATABASE_ENV_KEYS),
    open: openOnDatabase.bind(null, scope),
    buildApp: buildAppOnDatabase.bind(null, scope),
    createOwner: createOwner.bind(null, scope),
    createNeighbour: createNeighbour.bind(null, scope),
    runAsAdmin: runAsAdmin.bind(null, scope),
    alterDatabase: alterDatabase.bind(null, scope),
    holdTable: holdTable.bind(null, scope),
    openKeeper: openKeeper.bind(null, scope),
    reset: () => resetDatabase(env, name),
    ...openOnDatabase(scope),
  };
}
