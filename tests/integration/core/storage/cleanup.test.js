import { createContext, runInContext } from '#core/context/index.js';
import { now } from '#core/db/index.js';
import { createLogger } from '#core/logger/index.js';
import { removeOrphanFiles } from '#core/storage/cleanup.js';
import { createStorage } from '#core/storage/index.js';
import { toStorageKey } from '#core/storage/key.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  createUploadSection,
  listStored,
  removeTestUploads,
  toStorageKeyAt,
} from '#root/tests/helper/multipart.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import {
  after,
  before,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const MIN_AGE = '1d';
const DAY_MS = convertStringToMs('1d');

// Room for every file of a test in one batch, and a listing longer than the store.
const WIDE = Object.freeze({ batchSize: 50, maxBatches: 2, minAge: MIN_AGE });

const BYTES = Buffer.from('RIFF0000WEBPVP8 ');
const FOREIGN_NAME = 'notes.txt';

const REMOVE_FAILED_MESSAGE = 'An orphan file of the storage was not removed: the next run tries it again';
const QUERY_MESSAGE = 'Database query';
const NAMED_SQL = 'SELECT `avatar_key` AS storage_key FROM `users` WHERE `avatar_key` IN (:keys)';
const DELETE_FAILURE = 'Storage failed to delete a file: EPERM';

const SIGNATURE = 'removeOrphanFiles({ settings, signal, cursor })';
const REFUSAL = Object.freeze({
  SETTINGS: `${SIGNATURE} requires settings of its job: batchSize and maxBatches, positive integers, and minAge, a positive duration`,
  SIGNAL: `${SIGNATURE} requires signal to be an AbortSignal`,
  CURSOR: `${SIGNATURE} requires cursor to be null or a key of the store, as the run before gave it`,
});

if (!testDb.skip) {
  before(() => up());
  after(() => removeTestUploads());
}

// The moments are counted from the clock of the database, as the cleanup counts them.
async function readDbNowMs() {
  return (await testDb.run(() => now())).getTime();
}

// Keys made one millisecond after another, each a day older than minAge: their order is the order of the store.
async function toOldKeys(count) {
  const nowMs = await readDbNowMs();

  return Array.from({ length: count }, (unused, index) => toStorageKeyAt(nowMs - 2 * DAY_MS + index));
}

function nameByUser(key) {
  return testDb.readRows('INSERT INTO users (id, avatar_key) VALUES (:id, :key)', { id: uuidv7(), key });
}

// A root of the test's own, and the storage of the context through "wrap" when a test needs to see its calls.
function openStore(t, { wrap = (storage) => storage, level = 'warn' } = {}) {
  const pool = testDb.open({ upload: createUploadSection() }, t);
  const { config } = pool;
  const storage = createStorage(config.upload.storage, { baseUrl: config.app.url });
  const sink = createLogSink();
  const context = createContext({
    config,
    log: createLogger({ level, stream: sink.stream }),
    db: pool.db,
    storage: wrap(storage),
  });

  async function store(keys) {
    await Promise.all(keys.map((key) => storage.put(key, BYTES)));

    return keys;
  }

  return {
    root: config.upload.storage.root,
    sink,
    store,
    clean: (options) => runInContext(context, () => removeOrphanFiles(options)),
  };
}

async function readStored(root) {
  return (await listStored(root)).toSorted();
}

describe('removeOrphanFiles', { skip: testDb.skip }, () => {
  test('removes an old file no row names, and keeps one a row names, a young one, one without a time, one ahead of the clock and a foreign file', async (t) => {
    const { root, store, clean } = openStore(t);
    const nowMs = await readDbNowMs();
    const [orphan, named] = await toOldKeys(2);
    const kept = [named, toStorageKey('png'), `${randomUUID()}.webp`, toStorageKeyAt(nowMs + 2 * DAY_MS)];

    await store([orphan, ...kept]);
    await writeFile(nodePath.join(root, FOREIGN_NAME), 'foreign');
    await nameByUser(named);

    assert.deepEqual(await clean({ settings: WIDE }), { count: 1, isCapped: false, cursor: null });
    assert.deepEqual(await readStored(root), [...kept, FOREIGN_NAME].toSorted());
  });

  test('walks the store with its cursor from one run to the next, and starts over once a run has reached its end', async (t) => {
    const { root, store, clean } = openStore(t);
    const settings = { batchSize: 1, maxBatches: 2, minAge: MIN_AGE };
    const [, second, third, fourth] = await store(await toOldKeys(5));

    await nameByUser(third);

    const runs = await mapSeries([null, second, fourth, null], (cursor) => clean({ settings, cursor }));

    assert.deepEqual(runs, [
      { count: 2, isCapped: true, cursor: second },
      { count: 1, isCapped: true, cursor: fourth },
      { count: 1, isCapped: false, cursor: null },
      { count: 0, isCapped: false, cursor: null },
    ]);
    assert.deepEqual(await readStored(root), [third]);
  });

  test('stops before the next batch once its signal aborts, with the last key it went through, and a signal aborted before removes nothing', async (t) => {
    const controller = new AbortController();
    const { root, store, clean } = openStore(t, {
      wrap: (storage) => ({
        ...storage,
        async delete(key) {
          controller.abort();

          return storage.delete(key);
        },
      }),
    });
    const settings = { batchSize: 1, maxBatches: 4, minAge: MIN_AGE };
    const [first, ...rest] = await store(await toOldKeys(4));

    assert.deepEqual(await clean({ settings, signal: controller.signal }), { count: 1, isCapped: true, cursor: first });
    assert.deepEqual(await clean({ settings, signal: AbortSignal.abort(), cursor: first }), { count: 0, isCapped: true, cursor: first });
    assert.deepEqual(await readStored(root), rest);
  });

  test('goes on past a file it fails to remove, with a warning that names the file, and counts only what it removed', async (t) => {
    const failing = { key: null };
    const {
      root, sink, store, clean,
    } = openStore(t, {
      wrap: (storage) => ({
        ...storage,
        async delete(key) {
          if (key === failing.key) {
            throw new Error(DELETE_FAILURE);
          }

          return storage.delete(key);
        },
      }),
    });
    const keys = await store(await toOldKeys(3));

    [, failing.key] = keys;

    assert.deepEqual(await clean({ settings: WIDE }), { count: 2, isCapped: false, cursor: null });
    assert.deepEqual(await readStored(root), [failing.key]);
    assert.deepEqual(findLogLines(sink, REMOVE_FAILED_MESSAGE).map((line) => [line.level, line.storage, line.err.message]), [
      [LOG_LEVEL.WARN, { file: failing.key }, DELETE_FAILURE],
    ]);
  });

  test('asks the database once for a batch with old files, by the columns of STORAGE_KEY_COLUMNS, and never for a batch of young ones', async (t) => {
    const { sink, store, clean } = openStore(t, { level: 'info' });
    const settings = { batchSize: 2, maxBatches: 2, minAge: MIN_AGE };
    const young = [toStorageKey('webp'), toStorageKey('webp')];

    await store([...await toOldKeys(2), ...young]);

    assert.deepEqual(await clean({ settings }), { count: 2, isCapped: true, cursor: young.at(-1) });
    assert.equal(findLogLines(sink, QUERY_MESSAGE).filter((line) => line.sql === NAMED_SQL).length, 1);
  });

  test('finds nothing to do in a store that has no root yet', async (t) => {
    const { root, clean } = openStore(t);

    assert.deepEqual(await clean({ settings: WIDE }), { count: 0, isCapped: false, cursor: null });
    assert.deepEqual(await readStored(root), []);
  });

  test('refuses settings that are not those of its job, a signal that is not an AbortSignal and a cursor that is not a key, and removes nothing', async (t) => {
    const { root, store, clean } = openStore(t);
    const keys = await store(await toOldKeys(1));
    const calls = [
      [undefined, REFUSAL.SETTINGS],
      [{}, REFUSAL.SETTINGS],
      [{ settings: null }, REFUSAL.SETTINGS],
      [{ settings: { ...WIDE, batchSize: 0 } }, REFUSAL.SETTINGS],
      [{ settings: { ...WIDE, maxBatches: 1.5 } }, REFUSAL.SETTINGS],
      [{ settings: { ...WIDE, minAge: '0s' } }, REFUSAL.SETTINGS],
      [{ settings: { ...WIDE, minAge: DAY_MS } }, REFUSAL.SETTINGS],
      [{ settings: WIDE, signal: {} }, REFUSAL.SIGNAL],
      [{ settings: WIDE, cursor: FOREIGN_NAME }, REFUSAL.CURSOR],
      [{ settings: WIDE, cursor: '' }, REFUSAL.CURSOR],
      [{ settings: WIDE, cursor: keys[0].toUpperCase() }, REFUSAL.CURSOR],
    ];

    await Promise.all(calls.map(([options, message]) => assert.rejects(clean(options), { name: 'TypeError', message })));
    assert.deepEqual(await readStored(root), keys);
  });
});
