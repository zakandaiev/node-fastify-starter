import { deleteEndedSessions } from '#core/auth/session.js';
import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { ISOLATION_LEVEL } from '#enums/isolation-level.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { inspect } from 'node:util';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const KEEP_FOR = '1d';
const LIMIT = 1000;
const HOUR_MS = convertStringToMs('1h');
const DAY_MS = convertStringToMs('1d');

// Most of a small table: a DELETE of so many ids reads the whole table unless it is told which index to take.
const ENDED_ROWS = 40;
const LIVE_ROWS = 20;

// A statement that waits for the row the test holds fails in a second, not in the seconds of the tests.
const HURRIED_DB = Object.freeze({ lockWaitTimeout: '1s' });

const INSERT_SQL = `
  INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, revoked_at)
  VALUES (:id, :userId, :hash, :expiresAt, :revokedAt)
`;
const SPREAD_SQL = `
  INSERT INTO sessions (user_id, refresh_token_hash, expires_at)
  SELECT :userId, SHA2(CONCAT(:userId, seq), 256), CURRENT_TIMESTAMP(3) + INTERVAL :days DAY
  FROM seq_1_to_${ENDED_ROWS}
`;

const REFUSAL = 'deleteEndedSessions({ keepFor, limit }) requires keepFor to be a positive duration, such as "30d", and limit a positive integer';
const LEVEL_REFUSAL = /cannot change the level of the transaction it is nested in/;

const user = { id: null };

if (!testDb.skip) {
  before(async () => {
    await up();
    user.id = uuidv7();
    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: user.id });
  });

  beforeEach(() => testDb.readRows('DELETE FROM sessions'));
}

// The moments are counted from the clock of the database, as the cleanup counts them.
async function readDbNowMs() {
  return (await testDb.run(() => now())).getTime();
}

async function insertSession({ id = uuidv7(), expiresAt, revokedAt = null }) {
  await testDb.readRows(INSERT_SQL, {
    id,
    userId: user.id,
    hash: sha256(id),
    expiresAt,
    revokedAt,
  });

  return id;
}

async function readIds() {
  const rows = await testDb.readRows('SELECT id FROM sessions ORDER BY id');

  return rows.map((row) => row.id);
}

function cleanUp(limit = LIMIT, pool = testDb) {
  return pool.run(() => deleteEndedSessions({ keepFor: KEEP_FOR, limit }));
}

describe('deleteEndedSessions', { skip: testDb.skip }, () => {
  test('deletes the sessions that expired longer than keepFor ago, revoked or not, and keeps one expired lately, a live one and one revoked lately', async () => {
    const nowMs = await readDbNowMs();

    function ago(ms) {
      return new Date(nowMs - ms);
    }

    function ahead(ms) {
      return new Date(nowMs + ms);
    }

    await insertSession({ expiresAt: ago(2 * DAY_MS) });
    await insertSession({ expiresAt: ago(3 * DAY_MS), revokedAt: ago(10 * DAY_MS) });

    const kept = await mapSeries([
      { expiresAt: ago(HOUR_MS) },
      { expiresAt: ahead(DAY_MS) },
      { expiresAt: ahead(10 * DAY_MS), revokedAt: ago(HOUR_MS) },
      { expiresAt: ago(HOUR_MS), revokedAt: ago(2 * DAY_MS) },
    ], (session) => insertSession(session));

    assert.equal(await cleanUp(), 2);
    assert.deepEqual(await readIds(), kept.toSorted());
    assert.equal(await cleanUp(), 0);
  });

  test('deletes at most limit sessions in a call, those that expired first first, and of two that expired at once the one of the smaller id', async () => {
    const nowMs = await readDbNowMs();
    const [smaller, greater] = [uuidv7(), uuidv7()];
    const tied = new Date(nowMs - 5 * DAY_MS);

    await insertSession({ expiresAt: new Date(nowMs - 6 * DAY_MS) });
    await insertSession({ id: greater, expiresAt: tied });
    await insertSession({ id: smaller, expiresAt: tied });

    const fourth = await insertSession({ expiresAt: new Date(nowMs - 4 * DAY_MS) });
    const fifth = await insertSession({ expiresAt: new Date(nowMs - 3 * DAY_MS) });
    const steps = await mapSeries([2, 2, 2, 2], async (limit) => ({ count: await cleanUp(limit), left: await readIds() }));

    assert.deepEqual(steps, [
      { count: 2, left: [greater, fourth, fifth].toSorted() },
      { count: 2, left: [fifth] },
      { count: 1, left: [] },
      { count: 0, left: [] },
    ]);
  });

  test('passes over an ended session another transaction holds, and waits for no live one: the rest go, and the held one goes once it is let go', async (t) => {
    const hurried = testDb.open({ db: HURRIED_DB }, t);
    const nowMs = await readDbNowMs();
    const held = await insertSession({ expiresAt: new Date(nowMs - 2 * DAY_MS) });
    const live = await insertSession({ expiresAt: new Date(nowMs + DAY_MS) });
    const keeper = await testDb.openKeeper(t);

    await testDb.readRows(SPREAD_SQL, { userId: user.id, days: -2 });
    await mapSeries(Array.from({ length: LIVE_ROWS }), () => insertSession({ expiresAt: new Date(nowMs + DAY_MS) }));
    await testDb.readRows('ANALYZE TABLE sessions');
    await keeper.holdRow('sessions', held);
    await keeper.query('SELECT id FROM sessions WHERE id = ? FOR UPDATE', [live]);

    const outcome = await Promise.allSettled([cleanUp(LIMIT, hurried)]);

    assert.deepEqual(outcome.map(({ status, value, reason }) => value ?? `${status}: ${inspect(reason)}`), [ENDED_ROWS]);
    assert.ok((await readIds()).includes(held));

    await keeper.release();

    assert.equal(await cleanUp(LIMIT, hurried), 1);
    assert.equal((await readIds()).length, LIVE_ROWS + 1);
  });

  test('refuses a keepFor that is not a positive duration and a limit that is not a positive integer, and deletes nothing', async () => {
    const nowMs = await readDbNowMs();
    const id = await insertSession({ expiresAt: new Date(nowMs - 2 * DAY_MS) });
    const calls = [
      ...[undefined, null, '', '30', 30, '0s', '-1d', '1x', ['1d']].map((keepFor) => ({ keepFor, limit: LIMIT })),
      ...[undefined, null, 0, -1, 1.5, '2', Number.NaN, Infinity].map((limit) => ({ keepFor: KEEP_FOR, limit })),
    ];

    await Promise.all(calls.map((call) => assert.rejects(testDb.run(() => deleteEndedSessions(call)), { name: 'TypeError', message: REFUSAL })));
    await assert.rejects(testDb.run(() => deleteEndedSessions()), { name: 'TypeError', message: REFUSAL });
    assert.deepEqual(await readIds(), [id]);
  });

  test('is refused by a transaction of another level around it, the default one too', async () => {
    const nowMs = await readDbNowMs();
    const id = await insertSession({ expiresAt: new Date(nowMs - 2 * DAY_MS) });
    const levels = [undefined, ISOLATION_LEVEL.REPEATABLE_READ, ISOLATION_LEVEL.SERIALIZABLE];

    await mapSeries(levels, (isolation) => assert.rejects(
      testDb.run(() => withTransaction(() => deleteEndedSessions({ keepFor: KEEP_FOR, limit: LIMIT }), { isolation })),
      { name: 'TypeError', message: LEVEL_REFUSAL },
    ));
    assert.deepEqual(await readIds(), [id]);
  });
});
