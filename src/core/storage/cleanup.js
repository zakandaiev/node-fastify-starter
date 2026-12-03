import { getContext } from '#core/context/index.js';
import { getDb, now } from '#core/db/index.js';
import { getStorage } from '#core/storage/index.js';
import { isStorageKey } from '#core/storage/key.js';
import { STORAGE_KEY_COLUMNS } from '#enums/table.js';
import { chunk } from '#utils/array.js';
import { assertSignal } from '#utils/async.js';
import { convertStringToMs, isPositiveDuration } from '#utils/date.js';
import { UUID_LENGTH, uuidTimestamp } from '#utils/id.js';
import { isObject, isPositiveInteger } from '#utils/type.js';

const SIGNATURE = 'removeOrphanFiles({ settings, signal, cursor })';

const REMOVE_FAILED_MESSAGE = 'An orphan file of the storage was not removed: the next run tries it again';

const UNION = ' UNION ALL ';

function assertRun({ settings, signal, cursor }) {
  const { batchSize, maxBatches, minAge } = isObject(settings)
    ? settings
    : {};

  if (!isPositiveInteger(batchSize) || !isPositiveInteger(maxBatches) || !isPositiveDuration(minAge)) {
    throw new TypeError(`${SIGNATURE} requires settings of its job: batchSize and maxBatches, positive integers, and minAge, a positive duration`);
  }

  assertSignal(signal, SIGNATURE);

  if (cursor !== null && !isStorageKey(cursor)) {
    throw new TypeError(`${SIGNATURE} requires cursor to be null or a key of the store, as the run before gave it`);
  }
}

// The names of the tables and columns are the code's own, quoted by the driver: no value of a row or a file names one.
function toNamedSql(driver) {
  return Object.entries(STORAGE_KEY_COLUMNS)
    .flatMap(([table, columns]) => columns.map((column) => {
      const name = driver.quoteName(column);

      return `SELECT ${name} AS storage_key FROM ${driver.quoteName(table)} WHERE ${name} IN (:keys)`;
    }))
    .join(UNION);
}

// The age is that of the UUIDv7 the key was made with: a key of another version has no time and is never old, nor is
// one ahead of the clock of the database.
function isOld(key, { nowMs, minAgeMs }) {
  const madeAt = uuidTimestamp(key.slice(0, UUID_LENGTH));

  return madeAt !== null && nowMs - madeAt >= minAgeMs;
}

async function readNamedKeys(keys) {
  const db = getDb();
  const { rows } = await db.query(toNamedSql(db.driver), { keys });

  return new Set(rows.map((row) => row.storage_key));
}

// No field of the line is named "key": the logger hides the value of any field whose name holds one.
async function removeFile(key) {
  try {
    return await getStorage().delete(key);
  } catch (err) {
    getContext().log.warn({ err, storage: { file: key } }, REMOVE_FAILED_MESSAGE);

    return false;
  }
}

async function removeOrphans(batch, age) {
  const old = batch.filter((key) => isOld(key, age));

  if (!old.length) {
    return 0;
  }

  const named = await readNamedKeys(old);
  const removed = await Promise.all(old.filter((key) => !named.has(key)).map((key) => removeFile(key)));

  return removed.filter(Boolean).length;
}

async function walkBatches(batches, index, walk) {
  if (index === batches.length) {
    return { ...walk, isStopped: false };
  }

  if (walk.signal?.aborted) {
    return { ...walk, isStopped: true };
  }

  const count = walk.count + await removeOrphans(batches[index], walk.age);

  return walkBatches(batches, index + 1, { ...walk, count, cursor: batches[index].at(-1) });
}

// A stop or the deadline heard during the listing ends the run as one heard between batches does: capped, the rest left
// to the next run.
async function listKeys(listing) {
  try {
    return { keys: await getStorage().list(listing), isStopped: false };
  } catch (error) {
    if (listing.signal?.aborted && error === listing.signal.reason) {
      return { keys: [], isStopped: true };
    }

    throw error;
  }
}

export async function removeOrphanFiles({ settings, signal, cursor = null } = {}) {
  assertRun({ settings, signal, cursor });

  const { batchSize, maxBatches, minAge } = settings;
  const limit = batchSize * maxBatches;
  const nowMs = (await now()).getTime();
  const listed = await listKeys({ after: cursor, limit, signal });
  const walked = await walkBatches(chunk(listed.keys, batchSize), 0, {
    signal,
    age: { nowMs, minAgeMs: convertStringToMs(minAge) },
    count: 0,
    cursor,
  });
  const isCapped = listed.isStopped || walked.isStopped || listed.keys.length === limit;

  return {
    count: walked.count,
    isCapped,
    cursor: isCapped
      ? walked.cursor
      : null,
  };
}
