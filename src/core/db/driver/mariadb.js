import { bindSql } from '#core/db/binding.js';
import {
  createOverloadError,
  DbError,
  describeColumn,
  findDbError,
  isIdentifier,
  toDbError,
} from '#core/db/error.js';
import { assertIsolation } from '#core/db/isolation.js';
import {
  isSymbol,
  SYMBOL,
  TOKEN_TYPE,
  tokenizeSql,
} from '#core/db/lexer.js';
import { CHARSET } from '#enums/collation.js';
import { DB_ERROR_KIND } from '#enums/db-error-kind.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import {
  assertSignal,
  isTimeoutError,
  pLimit,
  sleep,
  withTimeout,
} from '#utils/async.js';
import { convertStringToMs, convertStringToSeconds, convertStringToWholeSeconds } from '#utils/date.js';
import { compact } from '#utils/object.js';
import { isArray, isFunction, isNonEmptyString } from '#utils/type.js';
import { createConnection, createPool, raw } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

const CLIENT_TIME_ZONE = 'Z';
const SESSION_TIME_ZONE = '+00:00';
const MESSAGE_LOCALE = 'en_US';
const UNESCAPED_SQL_MODE = 'NO_BACKSLASH_ESCAPES';
const EMPTY_AS_NULL_SQL_MODE = 'EMPTY_STRING_IS_NULL';

const LOCAL_FILES_OFF_FLAG = '-LOCAL_FILES';

const BOOLEAN_TYPE = 'TINY';
const BOOLEAN_LENGTH = 1;
const BOOLEAN_TRUE = '1';

// On the wire a JSON column of MariaDB is LONGTEXT: only the extended metadata of the field tells it is JSON.
const JSON_FORMAT = 'json';

const MIN_VERSION = Object.freeze({ major: 12, minor: 3 });
const VERSION_REGEXP = /^(\d+)\.(\d+)\.\d+(?:-\d+)?-MariaDB/;
const SQL_MODE_SEPARATOR = ',';
const UNSAFE_SQL_MODES = Object.freeze([UNESCAPED_SQL_MODE, EMPTY_AS_NULL_SQL_MODE, 'ANSI_QUOTES']);

const MULTIPLE_RESULTS_MESSAGE = 'The statement returned several result sets: one statement gives one, a procedure may select once';
const MULTIPLE_RESULTS_CODE = 'MULTIPLE_RESULT_SETS';

const SCRIPT_LEFT_DATABASE_MESSAGE = 'The script changed the database of its session: USE has no place in a script, and what followed it was written elsewhere';
const SCRIPT_LEFT_DATABASE_CODE = 'SCRIPT_LEFT_DATABASE';

const SEVERAL_STATEMENTS_MESSAGE = 'script.query(sql, binding) takes one statement with no semicolon inside it: a compound statement (BEGIN ... END, IF ... END IF) and a text of several are run with script.run(text)';
const SEVERAL_STATEMENTS_CODE = 'SEVERAL_STATEMENTS';

const ABORTED_MESSAGE = 'The connection was closed with a statement in flight';

const VERIFY_TIMEOUT_MESSAGE = 'The database did not answer the check of its server within config.db.verifyTimeout: it took the connection and stayed silent';
const VERIFY_TIMEOUT_CODE = 'VERIFY_TIMEOUT';

const CLOSE_TIMEOUT_MESSAGE = 'The pool of the database did not close within config.db.closeTimeout';
const CLOSE_TIMEOUT_CODE = 'CLOSE_TIMEOUT';

const ABORT_EVENT = 'abort';
const CONNECTION_EVENT = 'connection';
const CLOSE_EVENT = 'close';
const DATA_EVENT = 'data';
const REJECTED = 'rejected';

const UNREADABLE_JSON_CODE = 'UNREADABLE_JSON';
const DUPLICATE_COLUMN_CODE = 'DUPLICATE_COLUMN';

const NAME_QUOTE = '`';

// A comma takes the place of a mode, not an empty string: under EMPTY_STRING_IS_NULL an empty literal is NULL
// and would wipe the whole sql_mode, strict mode included. That mode goes out too: it reads a bound '' as NULL.
const SQL_MODE_SQL = `sql_mode = REPLACE(REPLACE(@@sql_mode, '${UNESCAPED_SQL_MODE}', ','), '${EMPTY_AS_NULL_SQL_MODE}', ',')`;

// The values are escaped on the client for this charset and with backslashes, the text of an error is read in English,
// and an aggregate (GROUP_CONCAT, JSON_ARRAYAGG) longer than group_concat_max_len is cut without an error.
export const SESSION_SQL = [
  `SET NAMES ${CHARSET}`,
  `time_zone = '${SESSION_TIME_ZONE}'`,
  SQL_MODE_SQL,
  'autocommit = 1',
  `lc_messages = '${MESSAGE_LOCALE}'`,
  'group_concat_max_len = @@max_allowed_packet',
].join(', ');

// A wrapper of the pool is new on every hand-out, the connection under it is the same.
const sessions = new WeakSet();

const SERVER_SQL = 'SELECT VERSION() AS version, @@session.time_zone AS timeZone, @@session.sql_mode AS sqlMode';
const PING_SQL = 'SELECT 1';

// QUESTIONS counts every statement the server has started for the session, each statement of a script included.
// BYTES_RECEIVED tells whether that count can be trusted: FLUSH STATUS in a script sets both to zero.
const SCRIPT_STATE_SQL = `
  SELECT
    DATABASE() AS name,
    (SELECT CAST(variable_value AS UNSIGNED) FROM information_schema.session_status WHERE variable_name = 'QUESTIONS') AS questionCount,
    (SELECT CAST(variable_value AS UNSIGNED) FROM information_schema.session_status WHERE variable_name = 'BYTES_RECEIVED') AS receivedByteCount
`;
const BEGIN_SQL = 'START TRANSACTION';
const COMMIT_SQL = 'COMMIT';
const ROLLBACK_SQL = 'ROLLBACK';

// Under the default level a write to a row another session has changed since the transaction first read fails
// the whole transaction (ER_CHECKREAD): a script that runs beside traffic would meet that often. For the
// session, not for one transaction: a script may open transactions of its own.
const SCRIPT_SESSION_SQL = `SET SESSION TRANSACTION ISOLATION LEVEL ${ISOLATION_LEVEL.READ_COMMITTED}`;

const SCRIPT_SAVEPOINT = 'script_start';
const SAVEPOINT_SQL = `SAVEPOINT ${SCRIPT_SAVEPOINT}`;
const UNDO_SQL = `ROLLBACK TO SAVEPOINT ${SCRIPT_SAVEPOINT}`;

// One kill is not enough for a text. The server drops one that finds its statement done, and GET_LOCK() and DO SLEEP()
// take it for their answer: the text goes on. One that falls between two statements ends the text without its last
// packet, and the client waits for that packet for ever.
const KILL_SQL = 'KILL QUERY :id';

// A session with a kill pending is listed as "Killed", idle or not; one listed as "Busy" is at work and shows no text.
const IDLE_SESSION_SQL = `
  SELECT id
  FROM information_schema.processlist
  WHERE id = :id AND command IN ('Sleep', 'Killed') AND info IS NULL
`;

// The packet the server has not sent: the mark of an error, 1317 (ER_QUERY_INTERRUPTED) in two bytes, SQLSTATE, text.
const INTERRUPTED_PAYLOAD = Buffer.concat([
  Buffer.from([0xff, 0x25, 0x05]),
  Buffer.from('#70100Query execution was interrupted'),
]);

// MariaDB keeps as JSON more than JSON.parse reads ("1.", "[1e]", "\d" in a string), and its error, thrown in the row
// parser of mysql2, would name no column.
function readJson(field, next, onUnreadable) {
  try {
    return next();
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }

    onUnreadable?.(field.name);

    return null;
  }
}

// field.string() reads NULL as null: compared straight to "1" it would come back as false.
function castField(field, next, onUnreadableJson) {
  if (field.extendedFormat === JSON_FORMAT) {
    return readJson(field, next, onUnreadableJson);
  }

  if (field.type !== BOOLEAN_TYPE || field.length !== BOOLEAN_LENGTH) {
    return next();
  }

  const text = field.string();

  return text === null
    ? null
    : text === BOOLEAN_TRUE;
}

// Without verifyIdentity mysql2 takes any certificate the CA has signed, and with the system bundle any public site.
function toSslOptions(config) {
  if (!isNonEmptyString(config.caFile)) {
    return false;
  }

  if (isIP(config.host)) {
    throw new TypeError('config.db.caFile requires config.db.host to be a host name, not an IP address: mysql2 gives TLS no name for an address, and the certificate of the server would be checked against "localhost"');
  }

  return { ca: readFileSync(config.caFile, 'utf8'), rejectUnauthorized: true, verifyIdentity: true };
}

function toConnectionOptions(config) {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    charset: CHARSET,
    timezone: CLIENT_TIME_ZONE,
    dateStrings: false,
    decimalNumbers: true,
    supportBigNumbers: true,
    namedPlaceholders: false,
    multipleStatements: false,
    connectTimeout: convertStringToMs(config.connectTimeout),
    // Node passes the delay on to TCP in whole seconds, rounded down: one below a second is no delay TCP takes.
    enableKeepAlive: true,
    keepAliveInitialDelay: convertStringToMs(config.keepAliveDelay),
    typeCast: castField,
    // With the capability announced and no stream to read from, mysql2 fails LOAD DATA LOCAL on the client
    // while the server goes on with the rest of a script. Without it the server refuses the statement itself.
    flags: [LOCAL_FILES_OFF_FLAG],
    ssl: toSslOptions(config),
  };
}

// mysql2 never queues: the gate in withConnection() asks for no more connections than the pool has.
function toPoolOptions(connectionOptions, config) {
  return {
    ...connectionOptions,
    waitForConnections: false,
    connectionLimit: config.connectionLimit,
  };
}

function isSupportedVersion(version) {
  const [, major, minor] = VERSION_REGEXP.exec(String(version)) ?? [];

  return Number(major) > MIN_VERSION.major
    || (Number(major) === MIN_VERSION.major && Number(minor) >= MIN_VERSION.minor);
}

// Under NO_BACKSLASH_ESCAPES a quote after a backslash ends the literal, under EMPTY_STRING_IS_NULL a bound '' is
// NULL: the session statement takes both out, and this proves it did. ANSI_QUOTES cannot be taken out of a combined
// mode such as ANSI: there a double quote opens a name, and the lexer reads the statement differently from the server.
export function assertServer({ version, timeZone, sqlMode } = {}) {
  if (!isSupportedVersion(version)) {
    throw new Error(`MariaDB ${MIN_VERSION.major}.${MIN_VERSION.minor} or newer is required, the server reports "${version}"`);
  }

  if (timeZone !== SESSION_TIME_ZONE) {
    throw new Error(`The database session must run in UTC, its time_zone is "${timeZone}"`);
  }

  const unsafeMode = String(sqlMode)
    .split(SQL_MODE_SEPARATOR)
    .find((mode) => UNSAFE_SQL_MODES.includes(mode));

  if (unsafeMode) {
    throw new Error(`The sql_mode ${unsafeMode} is not supported: remove it from the sql_mode of the server`);
  }
}

// The second wait is for a table another session has locked, such as a dump: it would last a day.
function buildPoolSessionSql(config) {
  const seconds = convertStringToWholeSeconds(config.lockWaitTimeout);

  return `${SESSION_SQL}, innodb_lock_wait_timeout = ${seconds}, lock_wait_timeout = ${seconds}`;
}

export async function initSession(connection, sql = SESSION_SQL) {
  if (sessions.has(connection.connection)) {
    return false;
  }

  try {
    await connection.query(sql);
  } catch (error) {
    connection.destroy();

    throw toDbError(error, { isConnectFailure: true });
  }

  sessions.add(connection.connection);

  return true;
}

function createUnreadableJsonError(name) {
  return new DbError(`A row of the result cannot be read: ${describeColumn(name)} holds a text the server takes for JSON and JSON.parse refuses`, {
    code: UNREADABLE_JSON_CODE,
    isExecuted: true,
  });
}

function createDuplicateColumnError(name) {
  return new DbError(`A row keeps one value for a name, and ${describeColumn(name)} comes twice in the result: give each column a name of its own with an alias`, {
    code: DUPLICATE_COLUMN_CODE,
    isExecuted: true,
  });
}

// mysql2 drops a connection it has lost, but not one the server closed after an error of the class 08
// (a packet too large): left in the pool, it would fail the statement of the next caller.
async function run(connection, text) {
  let unreadableColumn = null;
  let result;

  function markUnreadable(name) {
    unreadableColumn ??= name;
  }

  try {
    result = await connection.query({ sql: text, typeCast: (field, next) => castField(field, next, markUnreadable) });
  } catch (error) {
    const dbError = toDbError(error);

    if (findDbError(dbError)?.isFatal) {
      connection.destroy();
    }

    throw dbError;
  }

  if (unreadableColumn !== null) {
    throw createUnreadableJsonError(unreadableColumn);
  }

  return result;
}

async function connect(state) {
  try {
    return await state.pool.getConnection();
  } catch (error) {
    throw toDbError(error, { isConnectFailure: !state.isClosed });
  }
}

// A connection that is out is cut by an abort, during the session statement too: a server that greets and then goes
// silent leaves that one unanswered as well.
async function runOnConnection(state, fn, signal) {
  const connection = await connect(state);

  if (signal?.aborted) {
    connection.release();

    throw signal.reason;
  }

  function onAbort() {
    abort(connection);
  }

  signal?.addEventListener(ABORT_EVENT, onAbort, { once: true });

  try {
    await initSession(connection, state.sessionSql);

    return await fn(connection);
  } finally {
    signal?.removeEventListener(ABORT_EVENT, onAbort);
    connection.release();
  }
}

// The gate cannot take a waiter out of its queue: one whose caller has given up stays there until its turn, which it
// passes on at once, and until then it is not counted against the queue.
function readQueueLength(state) {
  return Math.max(0, state.gate.pendingCount - state.abandonedCount);
}

// A turn that has begun is waited for: an abort cuts its connection, or gives back one still opening once it is open.
async function waitForTurn(state, fn, signal) {
  const { promise: whenAborted, reject } = Promise.withResolvers();

  function onAbort() {
    state.abandonedCount += 1;
    reject(signal.reason);
  }

  function takeTurn() {
    signal.removeEventListener(ABORT_EVENT, onAbort);

    if (signal.aborted) {
      state.abandonedCount -= 1;

      return false;
    }

    return runOnConnection(state, fn, signal);
  }

  signal.addEventListener(ABORT_EVENT, onAbort, { once: true });

  try {
    return await Promise.race([state.gate(takeTurn), whenAborted]);
  } finally {
    signal.removeEventListener(ABORT_EVENT, onAbort);
  }
}

async function withConnection(state, fn, { signal } = {}) {
  if (!isFunction(fn)) {
    throw new TypeError('withConnection(fn) requires a function');
  }

  assertSignal(signal, 'withConnection(fn, { signal })');
  signal?.throwIfAborted();

  if (state.gate.activeCount >= state.connectionLimit && readQueueLength(state) >= state.queueLimit) {
    state.rejectedCount += 1;

    throw createOverloadError();
  }

  return signal
    ? waitForTurn(state, fn, signal)
    : state.gate(() => runOnConnection(state, fn));
}

// mysql2 gets a finished text and no values, so its own formatter has nothing to replace.
function prepare(state, sql, binding) {
  return Object.freeze({ text: bindSql(sql, binding, { render: state.escape }).sql });
}

// mysql2 keeps one value for two columns of one name while "fields" lists both. The statement has run by then:
// a write with RETURNING outside a transaction stays.
function toRowsResult(rows, fields) {
  const names = fields.map((field) => field.name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);

  if (repeated !== undefined) {
    throw createDuplicateColumnError(repeated);
  }

  return { rows, affectedRows: rows.length, fields: names.map((name) => ({ name })) };
}

// CALL of a procedure that selects gives a list of results with a header at its end, and a list of field lists.
// More than one result set is refused, and by then the procedure has run: outside a transaction its writes stay.
function toResult(result, fields) {
  if (!isArray(result)) {
    return { rows: [], affectedRows: result.affectedRows, fields: [] };
  }

  if (!isArray(fields?.[0])) {
    return toRowsResult(result, fields);
  }

  if (isArray(fields[1])) {
    throw new DbError(MULTIPLE_RESULTS_MESSAGE, { code: MULTIPLE_RESULTS_CODE, isExecuted: true });
  }

  return toRowsResult(result[0], fields[0]);
}

async function execute(state, connection, { text }, { isTimeLimited = false } = {}) {
  try {
    const [result, fields] = await run(connection, isTimeLimited ? `${state.timeLimitPrefix}${text}` : text);

    return toResult(result, fields);
  } catch (error) {
    if (findDbError(error)?.kind === DB_ERROR_KIND.TIMEOUT) {
      state.timeoutCount += 1;
    }

    throw error;
  }
}

// The level holds for the next transaction only, then the session falls back to its default.
async function begin(connection, { isolation } = {}) {
  assertIsolation(isolation, 'begin(connection, { isolation })');

  if (isolation) {
    await run(connection, `SET TRANSACTION ISOLATION LEVEL ${isolation}`);
  }

  await run(connection, BEGIN_SQL);
}

async function commit(connection) {
  await run(connection, COMMIT_SQL);
}

async function rollback(connection) {
  await run(connection, ROLLBACK_SQL);
}

// A connection that may still hold an open transaction must not go back to the pool.
function destroy(connection) {
  connection.destroy();
}

// destroy() alone says goodbye and waits for the answer: the statement in flight would stay pending, and with it
// close() of the pool.
function abort(connection) {
  connection.destroy();
  connection.connection.stream.destroy(new Error(ABORTED_MESSAGE));
}

async function checkServer(state, connection) {
  const { rows: [server] } = await execute(state, connection, { text: SERVER_SQL });

  assertServer(server);

  return server.version;
}

// At the start nothing else ends the wait for a database that has greeted and then gone silent: the process would hang
// there, its health answered as alive.
async function verify(state) {
  try {
    return await withTimeout(
      (signal) => withConnection(state, (connection) => checkServer(state, connection), { signal }),
      state.verifyTimeoutMs,
    );
  } catch (error) {
    throw isTimeoutError(error)
      ? new DbError(VERIFY_TIMEOUT_MESSAGE, { code: VERIFY_TIMEOUT_CODE, cause: error })
      : error;
  }
}

// A session the server drops while it stands idle is told by an "error" event, which ends the process when nobody
// listens. mysql2 takes the first one by a listener it happens to leave behind: this does not rely on it.
async function connectAlone(options) {
  try {
    const connection = await createConnection(options);

    connection.on('error', () => {});

    return connection;
  } catch (error) {
    throw findDbError(toDbError(error));
  }
}

async function killAndLook(state, killer, binding) {
  await run(killer, prepare(state, KILL_SQL, binding).text);

  const { rows } = await execute(state, killer, prepare(state, IDLE_SESSION_SQL, binding));

  await killer.end();

  return { isIdle: rows.length > 0 };
}

// On the server, never by a cut socket: the server goes on with a statement whose client is gone. Through a connection
// of its own, with no database, which a dropped one would refuse: one of the pool may be the caller's only one. With a
// deadline: the run waits for the kill, also once its text has ended.
async function killStatement(state, connection) {
  const { connectionOptions } = state;

  try {
    const killer = await connectAlone({ ...connectionOptions, database: undefined });

    try {
      return await withTimeout(() => killAndLook(state, killer, { id: connection.threadId }), connectionOptions.connectTimeout);
    } catch (error) {
      abort(killer);

      throw error;
    }
  } catch {
    return { isIdle: false };
  }
}

// mysql2 sends nothing while it waits for an answer, and has no way to give the wait up: it is handed the answer here.
// QUESTIONS counts the ping in the place of the statement the kill has kept from starting.
async function answerForServer(state, connection) {
  const { stream, sequenceId } = connection.connection;
  const header = Buffer.from([INTERRUPTED_PAYLOAD.length, 0, 0, sequenceId]);

  stream.emit(DATA_EVENT, Buffer.concat([header, INTERRUPTED_PAYLOAD]));

  try {
    await withTimeout(() => run(connection, PING_SQL), state.killIntervalMs);
  } catch {
    abort(connection);
  }
}

// An idle session alone proves nothing: its answer may be on the way to the client or, with no byte come back yet, the
// text on the way to the server. The answer is missing once two looks in a row find it idle with nothing come between.
// Inside a packet the connection is cut: mysql2 would read what it is handed as the rest of that packet.
async function stopStatement(state, connection, { settled, bytesBefore, quietAt = null }) {
  const { isIdle } = await killStatement(state, connection);
  const { stream: { bytesRead }, packetParser } = connection.connection;

  if (isIdle && bytesRead === quietAt) {
    return packetParser.hasPendingData()
      ? abort(connection)
      : answerForServer(state, connection);
  }

  try {
    await sleep(state.killIntervalMs, { signal: settled });
  } catch {
    return false;
  }

  return stopStatement(state, connection, {
    settled,
    bytesBefore,
    quietAt: isIdle && bytesRead > bytesBefore
      ? bytesRead
      : null,
  });
}

// The kill is waited for: one that arrives while the session runs its next statement would stop that one. fn sends one
// text: between two of them an idle session would pass for one that has lost its answer.
async function runKillable(state, connection, fn, { signal } = {}) {
  if (!isFunction(fn)) {
    throw new TypeError('runKillable(connection, fn) requires a function');
  }

  assertSignal(signal, 'runKillable(connection, fn, { signal })');
  signal?.throwIfAborted();

  const { bytesRead: bytesBefore } = connection.connection.stream;
  const settled = new AbortController();
  const stop = { pending: null };

  function onAbort() {
    stop.pending = stopStatement(state, connection, { settled: settled.signal, bytesBefore });
  }

  signal?.addEventListener(ABORT_EVENT, onAbort, { once: true });

  try {
    return await fn();
  } finally {
    signal?.removeEventListener(ABORT_EVENT, onAbort);
    settled.abort();
    await stop.pending;
  }
}

// end() never rejects, also on a connection that is lost.
async function openScriptConnection(state, database) {
  const connection = await connectAlone({ ...state.connectionOptions, database, multipleStatements: true });

  await initSession(connection);

  try {
    await run(connection, SCRIPT_SESSION_SQL);
    await checkServer(state, connection);
  } catch (error) {
    await connection.end();

    throw error;
  }

  return connection;
}

async function readScriptState(state, connection) {
  const { rows: [scriptState] } = await execute(state, connection, { text: SCRIPT_STATE_SQL });

  return scriptState;
}

// The server answers a failed script with the error of one statement and no word about which one it was.
async function readFailedStatement(state, connection, { start, text }) {
  try {
    const { questionCount, receivedByteCount } = await readScriptState(state, connection);
    const isCounted = Number(receivedByteCount) >= Number(start.receivedByteCount) + Buffer.byteLength(text);

    return isCounted
      ? Number(questionCount) - Number(start.questionCount) - 1
      : null;
  } catch {
    return null;
  }
}

// The savepoint is still there only when nothing has ended the transaction since the script began: no DDL and
// no COMMIT of its own. Going back to it then undoes every write of the script, and the answer is the proof;
// a warning tells of a table that takes no part in transactions and has kept its rows.
async function undoScript(connection) {
  try {
    const [header] = await run(connection, UNDO_SQL);

    return header.warningStatus === 0;
  } catch {
    return false;
  }
}

// The raw error, whose "sql" is the whole script, goes no further than this.
async function toScriptError(state, connection, error, script) {
  const dbError = findDbError(toDbError(error, { isScript: true }));

  if (dbError.isFatal) {
    connection.destroy();

    return dbError;
  }

  const statementNumber = await readFailedStatement(state, connection, script);
  const isRolledBack = await undoScript(connection) || null;

  return Object.assign(dbError, compact({ statementNumber, isRolledBack }));
}

// As a raw value, which mysql2 does not read: behind a text that holds SET NAMES, were it in a comment, it asks for the
// charset of the session with a statement of its own, and QUESTIONS would count that one too.
function sendScript(connection, text) {
  return connection.query('?', [raw(text)]);
}

async function runScript(state, session, text, { signal } = {}) {
  if (!isNonEmptyString(text)) {
    throw new TypeError('script.run(text) requires the text of the script');
  }

  assertSignal(signal, 'script.run(text, { signal })');

  if (session.isRun) {
    throw new TypeError('script.run(text) runs one script on its connection: the next one needs a connection of its own');
  }

  signal?.throwIfAborted();

  const { connection } = session;

  session.isRun = true;
  await run(connection, BEGIN_SQL);
  await run(connection, SAVEPOINT_SQL);

  const start = await readScriptState(state, connection);

  try {
    await runKillable(state, connection, () => sendScript(connection, text), { signal });
  } catch (error) {
    throw signal?.aborted && error === signal.reason
      ? error
      : await toScriptError(state, connection, error, { start, text });
  }

  await run(connection, COMMIT_SQL);

  if ((await readScriptState(state, connection)).name !== start.name) {
    throw new DbError(SCRIPT_LEFT_DATABASE_MESSAGE, { code: SCRIPT_LEFT_DATABASE_CODE });
  }
}

// The connection of a script takes a text of several statements, and the result of "query" is read as
// the result of one: the second statement would run and its outcome be lost. The text is cut at its
// semicolon, after which only comments may stand: the server answers a comment there as one more statement.
function readOneStatement(sql) {
  const tokens = tokenizeSql(sql);
  const end = tokens.findIndex((token) => isSymbol(token, SYMBOL.SEMICOLON));

  if (end === -1) {
    return sql;
  }

  if (tokens.slice(end + 1).some((token) => token.type !== TOKEN_TYPE.COMMENT && !isSymbol(token, SYMBOL.SEMICOLON))) {
    throw new DbError(SEVERAL_STATEMENTS_MESSAGE, { code: SEVERAL_STATEMENTS_CODE });
  }

  return sql.slice(0, tokens[end].start);
}

async function queryScript(state, session, sql, binding) {
  const prepared = prepare(state, readOneStatement(sql), binding);

  try {
    return await execute(state, session.connection, prepared);
  } catch (error) {
    throw findDbError(error) ?? error;
  }
}

// One script per connection: a script leaves what it has set in its session (the checks of foreign keys, the
// sql_mode, variables). The database is named by the caller every time: a script must never land in one by default.
async function withScript(state, options, fn) {
  const database = options?.database;

  if (!isNonEmptyString(database) || !isFunction(fn)) {
    throw new TypeError('withScript({ database }, fn) requires the name of a database and a function');
  }

  const session = { connection: await openScriptConnection(state, database), isRun: false };

  try {
    return await fn(Object.freeze({
      query: queryScript.bind(null, state, session),
      run: runScript.bind(null, state, session),
    }));
  } finally {
    await session.connection.end();
  }
}

async function ping(state, { signal } = {}) {
  await withConnection(state, (connection) => run(connection, PING_SQL), { signal });

  return true;
}

// mysql2 sends COM_QUIT and leaves the socket to the server, so one the server keeps open, or one whose statement is
// never answered, would keep the process up.
function trackSockets(pool) {
  const sockets = new Set();

  pool.on(CONNECTION_EVENT, ({ stream }) => {
    sockets.add(stream);
    stream.once(CLOSE_EVENT, () => sockets.delete(stream));
  });

  return sockets;
}

function waitForClose(socket) {
  return new Promise((resolve) => {
    socket.once(CLOSE_EVENT, resolve);
  });
}

// COM_QUIT of a connection goes out behind the statement it runs, and is written by the time end() settles: a socket
// still open then is ended after it, and waited for.
async function endPool(state, signal) {
  const [ending] = await Promise.allSettled([state.pool.end()]);

  if (signal.aborted) {
    return false;
  }

  state.sockets.forEach((socket) => socket.end());
  await Promise.all([...state.sockets].map((socket) => waitForClose(socket)));

  if (ending.status === REJECTED) {
    throw toDbError(ending.reason);
  }

  return true;
}

function cutSockets(state, cause) {
  const count = state.sockets.size;

  state.sockets.forEach((socket) => socket.destroy());

  return new DbError(`${CLOSE_TIMEOUT_MESSAGE}: ${count} of its connections were cut`, { code: CLOSE_TIMEOUT_CODE, cause });
}

async function close(state) {
  if (state.isClosed) {
    return false;
  }

  state.isClosed = true;

  try {
    await withTimeout((signal) => endPool(state, signal), state.closeTimeoutMs, { isUnref: true });
  } catch (error) {
    throw isTimeoutError(error)
      ? cutSockets(state, error)
      : error;
  }

  return true;
}

function getStats(state) {
  return {
    connectionLimit: state.connectionLimit,
    queueLimit: state.queueLimit,
    activeCount: state.gate.activeCount,
    queueLength: readQueueLength(state),
    rejectedCount: state.rejectedCount,
    timeoutCount: state.timeoutCount,
  };
}

// Checked letter by letter, not escaped: a key of a request body that got here by mistake must not become SQL.
function quoteName(name) {
  if (!isIdentifier(name)) {
    throw new TypeError('A name of a table or a column must be 1 to 64 letters, digits and underscores and must not start with a digit');
  }

  return `\`${name}\``;
}

// A name the server or the config gave, such as the name of the database: any character may stand in it,
// so it is escaped, not checked.
function escapeName(name) {
  if (!isNonEmptyString(name)) {
    throw new TypeError('escapeName(name) requires a name');
  }

  return `${NAME_QUOTE}${name.replaceAll(NAME_QUOTE, `${NAME_QUOTE}${NAME_QUOTE}`)}${NAME_QUOTE}`;
}

export function createMariadbDriver(config) {
  const connectionOptions = toConnectionOptions(config);
  const pool = createPool(toPoolOptions(connectionOptions, config));
  const state = {
    pool,
    sockets: trackSockets(pool),
    connectionOptions,
    sessionSql: buildPoolSessionSql(config),
    gate: pLimit(config.connectionLimit),
    escape: (value) => pool.escape(value),
    connectionLimit: config.connectionLimit,
    queueLimit: config.queueLimit,
    timeLimitPrefix: `SET STATEMENT max_statement_time=${convertStringToSeconds(config.statementTimeout)} FOR `,
    killIntervalMs: convertStringToMs(config.killInterval),
    verifyTimeoutMs: convertStringToMs(config.verifyTimeout),
    closeTimeoutMs: convertStringToMs(config.closeTimeout),
    abandonedCount: 0,
    rejectedCount: 0,
    timeoutCount: 0,
    isClosed: false,
  };

  return Object.freeze({
    withConnection: withConnection.bind(null, state),
    prepare: prepare.bind(null, state),
    execute: execute.bind(null, state),
    runKillable: runKillable.bind(null, state),
    database: config.database,
    withScript: withScript.bind(null, state),
    verify: verify.bind(null, state),
    ping: ping.bind(null, state),
    close: close.bind(null, state),
    getStats: getStats.bind(null, state),
    begin,
    commit,
    rollback,
    destroy,
    abort,
    quoteName,
    escapeName,
  });
}
