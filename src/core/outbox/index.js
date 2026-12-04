import { alert } from '#core/alert/index.js';
import { readErrorCause, toErrorText } from '#core/alert/message.js';
import { getContext } from '#core/context/index.js';
import { deleteByIds, getDb } from '#core/db/index.js';
import { isInTransaction, withTransaction } from '#core/db/transaction.js';
import { findUniqueViolation } from '#core/error/classify.js';
import { assertOutboxQueue, OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { publish, REDIS_FAILURE } from '#core/redis/index.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { rowToCamel } from '#utils/case.js';
import {
  convertMsToMicroseconds,
  convertStringToMicroseconds,
  convertStringToMs,
  isPositiveDuration,
} from '#utils/date.js';
import { isUuid, uuidv7 } from '#utils/id.js';
import { spread } from '#utils/random.js';
import { toJsonTree } from '#utils/serialize.js';
import {
  isArray,
  isBoolean,
  isNonEmptyString,
  isNumber,
  isObject,
  isPositiveInteger,
} from '#utils/type.js';

export const WAKE_CHANNEL = 'outbox:wake';

// The lengths of the columns, in characters.
export const OUTBOX_DEDUP_KEY_MAX_LENGTH = 255;
export const OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH = 128;

// The field of the payload a cancel of a held row leaves for its next attempt.
const CANCEL_REASON_FIELD = 'cancelReason';
const LAST_ERROR_MAX_LENGTH = 500;

const LIST_SEPARATOR = ', ';
const KEY_SEPARATOR = ':';

const INSERT_SIGNATURE = 'insertOutboxRow(queue, { id, userId, type, channel, payload, dedupKey, isDone })';

const LEASE_EXPIRED_MESSAGE = 'lease expired';
const CLAIM_LOST_MESSAGE = 'An outbox row was taken from its claim before its outcome was recorded: a later attempt took it or it was cancelled, and a later attempt may repeat its work';
const FAILED_MESSAGE = 'An outbox row failed its last attempt';

const FAILED_KEY = 'outbox-failed';
const STUCK_KEY = 'outbox-stuck';

const STUCK_MESSAGES = Object.freeze({
  [OUTBOX_STATUS.PENDING]: 'The oldest due row has waited longer than config.worker.stuckAfter: no worker takes it',
  [OUTBOX_STATUS.PROCESSING]: 'The lease of the oldest claimed row ended longer than config.worker.stuckAfter ago: no worker takes it back',
});

// Under READ COMMITTED a locking read takes no gap lock: under REPEATABLE READ a claim and a recovery beside it deadlock
// on the gaps. Every row it reads stays locked until the commit, those its other conditions turn down and the first one
// past its range among them: a claim beside it passes them over for a round.
const CLAIM_TRANSACTION = Object.freeze({ isolation: ISOLATION_LEVEL.READ_COMMITTED, retry: true });

const STUCK_STATUSES = Object.freeze([OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING]);

// A row due now is due config.worker.clockSkew ago: a claim after the clock of the database has stepped back still takes it.
const DUE_NOW = 'CURRENT_TIMESTAMP(3) - INTERVAL :skewMicroseconds MICROSECOND';

function toKindColumns(queue) {
  return queue.hasChannel
    ? 'type, channel'
    : 'type';
}

function toInsertSql(queue, isDone) {
  const pairs = [
    ['id', ':id'],
    ...(queue.hasUser ? [['user_id', ':userId']] : []),
    ...(queue.hasChannel ? [['channel', ':channel']] : []),
    ['type', ':type'],
    ['payload', ':payload'],
    ['dedup_key', ':dedupKey'],
    ...(isDone
      ? [['status', ':status'], [queue.successAtColumn, 'CURRENT_TIMESTAMP(3)']]
      : [['next_attempt_at', DUE_NOW]]),
  ];
  const columns = pairs.map(([column]) => column).join(LIST_SEPARATOR);
  const values = pairs.map(([, value]) => value).join(LIST_SEPARATOR);

  return `INSERT INTO ${queue.table} (${columns}) VALUES (${values})`;
}

// In the order of the index, with the index named: a sort of its own, or a plan that reads the whole small table,
// would lock every ready row before it returns the first, and a claim beside it would skip them all.
function toReadySql(queue, columns) {
  const channelCondition = queue.hasChannel
    ? ' AND channel IN (:channels)'
    : '';

  return `
    SELECT ${columns}
    FROM ${queue.table} FORCE INDEX (${queue.readyIndex})
    WHERE status = :status AND next_attempt_at <= CURRENT_TIMESTAMP(3) AND type IN (:types)${channelCondition}
    ORDER BY next_attempt_at, id
    LIMIT :limit
    FOR UPDATE SKIP LOCKED
  `;
}

// A report is of the message recorded unless it names another provider, or another id where both name one: the rule of
// applyDeliveryReport(). A success without a delivery keeps what a report wrote.
const SAME_MESSAGE_SQL = `(:provider IS NULL OR ((provider IS NULL OR provider = :provider)
  AND (provider_message_id IS NULL OR :providerMessageId IS NULL OR provider_message_id = :providerMessageId)))`;

// A report of another message, an earlier attempt's, goes. SET assigns from the left, and each assignment reads the
// columns assigned before it: the provider, which every comparison reads, comes last.
const DELIVERY_SQL = `,
      delivered_at = IF(${SAME_MESSAGE_SQL}, delivered_at, NULL),
      undelivered_at = IF(${SAME_MESSAGE_SQL}, undelivered_at, NULL),
      provider_message_id = IF(${SAME_MESSAGE_SQL}, COALESCE(:providerMessageId, provider_message_id), :providerMessageId),
      provider = COALESCE(:provider, provider)`;

function toCompleteSql(queue, isSuccess) {
  const successAt = isSuccess
    ? `, ${queue.successAtColumn} = CURRENT_TIMESTAMP(3)`
    : '';
  const delivery = isSuccess && queue.hasDelivery
    ? DELIVERY_SQL
    : '';

  return `
    UPDATE ${queue.table}
    SET status = :status, claim_token = NULL, next_attempt_at = CURRENT_TIMESTAMP(3),
      payload = JSON_REMOVE(payload, '$.secret'), last_error = :error${successAt}${delivery}
    WHERE id = :id AND claim_token = :token AND status = :processing
  `;
}

function buildStatements(queue) {
  const { table } = queue;

  return Object.freeze({
    insert: toInsertSql(queue, false),
    insertDone: toInsertSql(queue, true),
    findDedupKey: `SELECT id FROM ${table} WHERE dedup_key = :dedupKey`,
    takeReady: toReadySql(queue, 'id'),
    takeExpired: toReadySql(queue, `id, claim_token, attempts, ${toKindColumns(queue)}`),
    claim: `
      UPDATE ${table} FORCE INDEX (PRIMARY)
      SET status = :processing, claim_token = :token, attempts = attempts + 1,
        next_attempt_at = CURRENT_TIMESTAMP(3) + INTERVAL :leaseMicroseconds MICROSECOND
      WHERE id IN (:ids)
    `,
    readClaimed: `SELECT * FROM ${table} WHERE id IN (:ids) AND claim_token = :token`,
    completeSuccess: toCompleteSql(queue, true),
    completeFinal: toCompleteSql(queue, false),
    retry: `
      UPDATE ${table}
      SET status = :pending, claim_token = NULL,
        next_attempt_at = CURRENT_TIMESTAMP(3) + INTERVAL :delayMicroseconds MICROSECOND, last_error = :error
      WHERE id = :id AND claim_token = :token AND status = :processing
    `,
    cancel: `
      UPDATE ${table} FORCE INDEX (PRIMARY)
      SET payload = IF(status = :pending, JSON_REMOVE(payload, '$.secret'), JSON_SET(payload, '$.${CANCEL_REASON_FIELD}', :error)),
        last_error = IF(status = :pending, :error, last_error),
        next_attempt_at = IF(status = :pending, CURRENT_TIMESTAMP(3), next_attempt_at),
        status = IF(status = :pending, :cancelled, status)
      WHERE id = :id AND status IN (:pending, :processing)
    `,
    release: `
      UPDATE ${table} FORCE INDEX (PRIMARY)
      SET status = :pending, claim_token = NULL, attempts = attempts - 1, next_attempt_at = ${DUE_NOW}
      WHERE id IN (:ids) AND claim_token = :token AND status = :processing
    `,
    readOldest: `
      SELECT ${toKindColumns(queue)}, next_attempt_at, CURRENT_TIMESTAMP(3) AS now
      FROM ${table} FORCE INDEX (${queue.readyIndex})
      WHERE status = :status AND next_attempt_at <= CURRENT_TIMESTAMP(3)
      ORDER BY next_attempt_at, id
      LIMIT 1
    `,
    readFinished: `
      SELECT id
      FROM ${table} FORCE INDEX (${queue.readyIndex})
      WHERE status = :status AND next_attempt_at < CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND
      ORDER BY next_attempt_at, id
      LIMIT :limit
    `,
    takeFinished: `
      SELECT id
      FROM ${table} FORCE INDEX (PRIMARY)
      WHERE id IN (:ids) AND status = :status AND next_attempt_at < CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND
      FOR UPDATE SKIP LOCKED
    `,
  });
}

const STATEMENTS = new Map(Object.values(OUTBOX_QUEUE).map((queue) => [queue, buildStatements(queue)]));

function readStatements(queue, signature) {
  return STATEMENTS.get(assertOutboxQueue(queue, signature));
}

// No statement on the tables of the outbox is cached, so these move no version of their table: every claim and every
// outcome would wait for Redis after its commit, and nothing reads those versions. The cleanup moves it, once a batch.
function run(sql, binding) {
  return getDb().query(sql, binding);
}

function readSkewMicroseconds() {
  return convertStringToMicroseconds(getContext().config.worker.clockSkew);
}

function readKind(queue, row) {
  return queue.hasChannel
    ? { type: row.type, channel: row.channel }
    : { type: row.type };
}

function isTextList(value) {
  return isArray(value) && value.every((item) => isNonEmptyString(item));
}

function assertFilter(queue, filter, signature) {
  const isChannelListRight = queue.hasChannel
    ? isTextList(filter?.channels)
    : filter?.channels === undefined;

  if (!isObject(filter) || !isTextList(filter.types) || !isChannelListRight) {
    throw new TypeError(`${signature} requires filter: the types this process knows, and their channels for a queue that has channels`);
  }
}

function assertLimit(limit, signature) {
  if (!isPositiveInteger(limit)) {
    throw new TypeError(`${signature} requires limit to be a positive integer`);
  }
}

function isEmptyFilter(filter) {
  return !filter.types.length || filter.channels?.length === 0;
}

function assertClaimedRow(row, signature) {
  if (!isUuid(row?.id) || !isUuid(row?.claimToken)) {
    throw new TypeError(`${signature} requires a row of claimRows(), with its id and claimToken`);
  }
}

// A worker whose lease has run out writes nothing over the row another attempt holds now, which may do the work again.
function isStillClaimed(queue, row, affectedRows) {
  if (affectedRows > 0) {
    return true;
  }

  getContext().log.warn({ outbox: { table: queue.table, id: row.id } }, CLAIM_LOST_MESSAGE);

  return false;
}

// Redis down loses the wake, not the rows: the poll of the worker finds them.
export async function wakeWorkers(queue) {
  assertOutboxQueue(queue, 'wakeWorkers(queue)');

  return (await publish(WAKE_CHANNEL, queue.table)) !== REDIS_FAILURE;
}

function assertOutboxRow(queue, row) {
  const isUserRight = row.userId === null || (queue.hasUser && isUuid(row.userId));
  const isChannelRight = queue.hasChannel
    ? isNonEmptyString(row.channel)
    : row.channel === undefined || row.channel === null;
  const isDedupKeyRight = row.dedupKey === null
    || (isNonEmptyString(row.dedupKey) && row.dedupKey.length <= OUTBOX_DEDUP_KEY_MAX_LENGTH);

  if (!isUuid(row.id) || !isUserRight || !isNonEmptyString(row.type) || !isChannelRight) {
    throw new TypeError(`${INSERT_SIGNATURE} requires a UUID id, a UUID userId or null, a type, and a channel for a queue that has channels and for no other`);
  }

  if (!isObject(row.payload) || !isDedupKeyRight || !isBoolean(row.isDone)) {
    throw new TypeError(`${INSERT_SIGNATURE} requires payload to be a plain object, dedupKey null or a text of up to ${OUTBOX_DEDUP_KEY_MAX_LENGTH} characters, and isDone a boolean`);
  }
}

async function hasDedupKey(statements, dedupKey) {
  const { rows } = await run(statements.findDedupKey, { dedupKey });

  return rows.length > 0;
}

// A duplicate that has won a race is told by its index: INSERT IGNORE would hide a broken foreign key or a value too
// long the same way, and ON DUPLICATE KEY UPDATE gives one affected row for a row that was there (FOUND_ROWS).
async function insertUnlessDuplicate(queue, statements, row) {
  try {
    await run(row.isDone ? statements.insertDone : statements.insert, {
      ...row,
      payload: JSON.stringify(toJsonTree(row.payload)),
      status: queue.successStatus,
      skewMicroseconds: readSkewMicroseconds(),
    });
  } catch (error) {
    if (findUniqueViolation(error)?.constraint === queue.dedupIndex) {
      return null;
    }

    throw error;
  }

  return row.id;
}

// The row commits with the event it is for, or not at all: outside a transaction the event could stay without its
// row, and a row could go out for an event that never happened.
export async function insertOutboxRow(queue, {
  id = uuidv7(),
  userId = null,
  type,
  channel,
  payload,
  dedupKey = null,
  isDone = false,
} = {}) {
  const statements = readStatements(queue, INSERT_SIGNATURE);
  const row = {
    id,
    userId,
    type,
    channel,
    payload,
    dedupKey,
    isDone,
  };

  assertOutboxRow(queue, row);

  if (!isInTransaction()) {
    throw new Error(`${INSERT_SIGNATURE} runs inside withTransaction(), with the event the row is for`);
  }

  if (dedupKey !== null && (await hasDedupKey(statements, dedupKey))) {
    return null;
  }

  return insertUnlessDuplicate(queue, statements, row);
}

// In the order of the claim: once claimed, the rows of a claim share one moment, the end of the lease.
async function readClaimed(statements, ids, token) {
  const { rows } = await run(statements.readClaimed, { ids, token });
  const byId = new Map(rows.map((row) => [row.id, rowToCamel(row)]));

  return ids.map((id) => byId.get(id));
}

async function takeReady(statements, {
  filter,
  limit,
  token,
  leaseMicroseconds,
}) {
  const { rows } = await run(statements.takeReady, {
    status: OUTBOX_STATUS.PENDING,
    types: filter.types,
    channels: filter.channels,
    limit,
  });
  const ids = rows.map((row) => row.id);

  if (!ids.length) {
    return [];
  }

  await run(statements.claim, {
    processing: OUTBOX_STATUS.PROCESSING,
    token,
    leaseMicroseconds,
    ids,
  });

  return readClaimed(statements, ids, token);
}

// The lease runs by the clock of the database, which every worker shares. The rows are read before the commit: a claim
// committed and then not read would hold its rows for a whole lease.
export async function claimRows(queue, { filter, limit } = {}) {
  const signature = 'claimRows(queue, { filter, limit })';
  const statements = readStatements(queue, signature);

  assertFilter(queue, filter, signature);
  assertLimit(limit, signature);

  const token = uuidv7();

  if (isEmptyFilter(filter)) {
    return { token, rows: [] };
  }

  const leaseMicroseconds = convertStringToMicroseconds(getContext().config.worker.lease);
  const rows = await withTransaction(() => takeReady(statements, {
    filter,
    limit,
    token,
    leaseMicroseconds,
  }), CLAIM_TRANSACTION);

  return { token, rows };
}

export function readBackoffDelay(attempts) {
  if (!isPositiveInteger(attempts)) {
    throw new TypeError('readBackoffDelay(attempts) requires the attempts made: a positive integer');
  }

  const { backoff, backoffSpread } = getContext().config.worker;
  const step = backoff[Math.min(attempts, backoff.length) - 1];

  return Math.round(spread(convertStringToMs(step), backoffSpread));
}

// The cause is what one failure shares with its repeats: the text of an error may name the recipient or the session, and
// a key of each row would never dedupe.
export async function alertFailedRow(queue, row, error, cause = readErrorCause(error)) {
  const kind = readKind(queue, row);

  await alert({
    title: `${queue.label} failed`,
    dedupeKey: [FAILED_KEY, queue.table, ...Object.values(kind), cause].join(KEY_SEPARATOR),
    error: {
      message: FAILED_MESSAGE,
      table: queue.table,
      id: row.id,
      ...kind,
      attempts: row.attempts,
      cause: error,
    },
  });

  return true;
}

function takeBack(statements, row) {
  const binding = {
    error: LEASE_EXPIRED_MESSAGE,
    id: row.id,
    token: row.claimToken,
    processing: OUTBOX_STATUS.PROCESSING,
  };

  if (row.isFailed) {
    return run(statements.completeFinal, { ...binding, status: OUTBOX_STATUS.FAILED });
  }

  return run(statements.retry, { ...binding, pending: OUTBOX_STATUS.PENDING, delayMicroseconds: row.delayMicroseconds });
}

// The attempt the lease took counts: a row that ends its worker every time it is tried fails as any other does. The
// delays are read before the first statement goes: a throw among them would leave a statement in flight unheld.
async function takeBackExpired(statements, { filter, limit }) {
  const { maxAttempts } = getContext().config.worker;
  const { rows } = await run(statements.takeExpired, {
    status: OUTBOX_STATUS.PROCESSING,
    types: filter.types,
    channels: filter.channels,
    limit,
  });
  const expired = rows.map((row) => ({
    ...rowToCamel(row),
    isFailed: row.attempts >= maxAttempts,
    delayMicroseconds: convertMsToMicroseconds(readBackoffDelay(Math.max(row.attempts, 1))),
  }));

  await Promise.all(expired.map((row) => takeBack(statements, row)));

  return expired;
}

export async function recoverRows(queue, { filter, limit } = {}) {
  const signature = 'recoverRows(queue, { filter, limit })';
  const statements = readStatements(queue, signature);

  assertFilter(queue, filter, signature);
  assertLimit(limit, signature);

  if (isEmptyFilter(filter)) {
    return 0;
  }

  const expired = await withTransaction(() => takeBackExpired(statements, { filter, limit }), CLAIM_TRANSACTION);
  const cause = new Error(LEASE_EXPIRED_MESSAGE);

  await Promise.all(expired.filter((row) => row.isFailed).map((row) => alertFailedRow(queue, row, cause)));

  return expired.length;
}

// The id a provider gave a message, as its column holds it, or null for none.
export function isProviderMessageId(value) {
  return value === null || (isNonEmptyString(value) && value.length <= OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH);
}

// The provider that took a message and the id it gave it: only a success of a queue that keeps them has one.
function assertDelivery(queue, delivery, { isSuccess, signature }) {
  if (delivery === null) {
    return true;
  }

  const isValid = isObject(delivery) && isNonEmptyString(delivery.provider) && isProviderMessageId(delivery.providerMessageId);

  if (!queue.hasDelivery || !isSuccess || !isValid) {
    throw new TypeError(`${signature} takes delivery, { provider, providerMessageId }, only with the success of a queue that keeps them: an id of up to ${OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH} characters or null`);
  }

  return true;
}

// The secret of the payload goes with the final status: no attempt will need it again.
export async function completeRow(queue, row, { status, error = null, delivery = null } = {}) {
  const signature = 'completeRow(queue, row, { status, error, delivery })';
  const statements = readStatements(queue, signature);

  assertClaimedRow(row, signature);

  const isSuccess = status === queue.successStatus;

  if (!isSuccess && status !== OUTBOX_STATUS.CANCELLED && status !== OUTBOX_STATUS.FAILED) {
    throw new TypeError(`${signature} requires status to be ${queue.successStatus}, ${OUTBOX_STATUS.CANCELLED} or ${OUTBOX_STATUS.FAILED}`);
  }

  assertDelivery(queue, delivery, { isSuccess, signature });

  const { affectedRows } = await run(isSuccess ? statements.completeSuccess : statements.completeFinal, {
    status,
    error: toErrorText(error, LAST_ERROR_MAX_LENGTH),
    id: row.id,
    token: row.claimToken,
    processing: OUTBOX_STATUS.PROCESSING,
    provider: delivery?.provider ?? null,
    providerMessageId: delivery?.providerMessageId ?? null,
  });

  return isStillClaimed(queue, row, affectedRows);
}

// The payload keeps its secret: the next attempt needs it.
export async function retryRow(queue, row, { error = null, delayMs } = {}) {
  const signature = 'retryRow(queue, row, { error, delayMs })';
  const statements = readStatements(queue, signature);

  assertClaimedRow(row, signature);

  if (!isNumber(delayMs) || delayMs < 0) {
    throw new TypeError(`${signature} requires delayMs: the milliseconds to wait, not below zero`);
  }

  const { affectedRows } = await run(statements.retry, {
    pending: OUTBOX_STATUS.PENDING,
    error: toErrorText(error, LAST_ERROR_MAX_LENGTH),
    delayMicroseconds: convertMsToMicroseconds(delayMs),
    id: row.id,
    token: row.claimToken,
    processing: OUTBOX_STATUS.PROCESSING,
  });

  return isStillClaimed(queue, row, affectedRows);
}

// The reason a row a worker held was cancelled for, which its next attempt, if one comes, takes instead of the work.
export function readCancelReason(row) {
  const reason = row?.payload?.[CANCEL_REASON_FIELD];

  return isNonEmptyString(reason)
    ? reason
    : null;
}

// The row of an event that has lost its point, such as the message of a code a newer code has ended: a pending row is
// cancelled at once, the attempt a worker holds goes its way and the next one, after a failure, is cancelled. Found by its
// key without a lock and written by its primary key, as a cleanup locks rows; the status is set last, as SET assigns from
// the left.
export async function cancelOutboxRow(queue, { dedupKey, reason } = {}) {
  const signature = 'cancelOutboxRow(queue, { dedupKey, reason })';
  const statements = readStatements(queue, signature);

  if (!isNonEmptyString(dedupKey) || dedupKey.length > OUTBOX_DEDUP_KEY_MAX_LENGTH || !isNonEmptyString(reason)) {
    throw new TypeError(`${signature} requires the dedup key of the row and the reason it is cancelled for`);
  }

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(), with the event that ends the row`);
  }

  const { rows: [row = null] } = await run(statements.findDedupKey, { dedupKey });

  if (row === null) {
    return false;
  }

  const { affectedRows } = await run(statements.cancel, {
    id: row.id,
    cancelled: OUTBOX_STATUS.CANCELLED,
    pending: OUTBOX_STATUS.PENDING,
    processing: OUTBOX_STATUS.PROCESSING,
    error: toErrorText(reason, LAST_ERROR_MAX_LENGTH),
  });

  return affectedRows > 0;
}

// An attempt never made is not counted: a stop must not bring a row nearer to its failure.
export async function releaseRows(queue, { ids, token } = {}) {
  const signature = 'releaseRows(queue, { ids, token })';
  const statements = readStatements(queue, signature);

  if (!isArray(ids) || !ids.every((id) => isUuid(id)) || !isUuid(token)) {
    throw new TypeError(`${signature} requires the ids of rows of one claim and its token`);
  }

  if (!ids.length) {
    return 0;
  }

  const { affectedRows } = await run(statements.release, {
    pending: OUTBOX_STATUS.PENDING,
    processing: OUTBOX_STATUS.PROCESSING,
    skewMicroseconds: readSkewMicroseconds(),
    ids,
    token,
  });

  return affectedRows;
}

async function readOldest(queue, statements, status) {
  const { rows: [row = null] } = await run(statements.readOldest, { status });

  if (!row) {
    return null;
  }

  return {
    status,
    ...readKind(queue, row),
    waitedMs: row.now.getTime() - row.next_attempt_at.getTime(),
  };
}

// By the clock of the database, of every type: a row that only an absent worker knows waits here too.
export async function findStuckRow(queue) {
  const statements = readStatements(queue, 'findStuckRow(queue)');
  const stuckAfterMs = convertStringToMs(getContext().config.worker.stuckAfter);
  const oldest = await Promise.all(STUCK_STATUSES.map((status) => readOldest(queue, statements, status)));
  const [longest = null] = oldest
    .filter((finding) => finding !== null && finding.waitedMs > stuckAfterMs)
    .toSorted((left, right) => right.waitedMs - left.waitedMs);

  return longest;
}

export async function checkStuckOutbox(queue) {
  const finding = await findStuckRow(queue);

  if (!finding) {
    return null;
  }

  await alert({
    title: `${queue.label} outbox is stuck`,
    dedupeKey: [STUCK_KEY, queue.table, finding.status].join(KEY_SEPARATOR),
    error: { message: STUCK_MESSAGES[finding.status], table: queue.table, ...finding },
  });

  return finding;
}

// The ids are read without a lock, then only those rows are locked: a locking read of the range of a status holds the
// first row past that range until the commit, under READ COMMITTED as well, and a claim passes over the due row held so.
async function takeFinished(statements, { status, keepMicroseconds, limit }) {
  const { rows: read } = await run(statements.readFinished, { status, keepMicroseconds, limit });

  if (!read.length) {
    return [];
  }

  const { rows } = await run(statements.takeFinished, { ids: read.map((row) => row.id), status, keepMicroseconds });

  return rows.map((row) => row.id);
}

async function deleteFinished(statements, [status, ...rest], { table, keepMicroseconds, limit }) {
  if (status === undefined || limit === 0) {
    return 0;
  }

  const count = await deleteByIds(table, await takeFinished(statements, { status, keepMicroseconds, limit }));

  return count + await deleteFinished(statements, rest, { table, keepMicroseconds, limit: limit - count });
}

// The age is that of next_attempt_at: every write that makes a row final sets it to its moment, and a row written done at
// once has the moment of its insert there.
export async function deleteFinishedRows(queue, { keepFor, limit } = {}) {
  const signature = 'deleteFinishedRows(queue, { keepFor, limit })';
  const statements = readStatements(queue, signature);

  if (!isPositiveDuration(keepFor)) {
    throw new TypeError(`${signature} requires keepFor to be a positive duration, such as "30d"`);
  }

  assertLimit(limit, signature);

  const statuses = [queue.successStatus, OUTBOX_STATUS.FAILED, OUTBOX_STATUS.CANCELLED];
  const keepMicroseconds = convertStringToMicroseconds(keepFor);

  return withTransaction(() => deleteFinished(statements, statuses, { table: queue.table, keepMicroseconds, limit }), CLAIM_TRANSACTION);
}
