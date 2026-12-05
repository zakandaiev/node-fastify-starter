import { ACCOUNT_FIELDS } from '#core/auth/user.js';
import { findNotifiedUser } from '#core/notification/recipient.js';
import { LOCALE } from '#enums/locale.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertTypeError } from '#root/tests/helper/error.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const SIGNATURE = 'findNotifiedUser(userId)';

// The id of a private chat is the id of the Telegram user, of up to 52 bits: above 32 of them, and still a safe integer.
const CHAT_ID = 2 ** 52 - 1;

const VERIFIED_AT = new Date('2026-11-19T10:00:00.000Z');
const LINKED_AT = new Date('2026-11-19T10:10:00.000Z');
const REFUSED_AT = new Date('2026-11-20T08:00:00.000Z');
const CHANGED_AT = new Date('2026-11-20T09:00:00.000Z');

const READ_FIELDS = Object.freeze([...ACCOUNT_FIELDS, 'updatedAt']);

// A read that waited for the lock of the row would fail at the lock wait of the tests, seconds before this.
const HANG_TIMEOUT_MS = 15000;

const FULL_USER_SQL = `
  INSERT INTO users (
    id, email, email_verified_at, email_undeliverable_at, phone, phone_verified_at, telegram_chat_id, telegram_linked_at,
    telegram_undeliverable_at, first_name, last_name, locale, timezone, is_email_muted, is_sms_muted, is_telegram_muted,
    is_push_muted, updated_at
  )
  VALUES (
    :id, :email, :verifiedAt, :refusedAt, :phone, :verifiedAt, :chatId, :linkedAt,
    NULL, 'Anna', 'Kovalenko', :locale, 'Europe/Kyiv', TRUE, FALSE, TRUE,
    TRUE, :changedAt
  )
`;
const BARE_USER_SQL = 'INSERT INTO users (id) VALUES (:id)';
const MUTE_SQL = 'UPDATE users SET is_sms_muted = TRUE, phone = NULL, phone_verified_at = NULL, status = :status WHERE id = :id';

// One chat belongs to one account: only the test that reads the chat links one.
async function insertFullUser({ chatId = null } = {}) {
  const id = uuidv7();

  await testDb.readRows(FULL_USER_SQL, {
    id,
    email: `${id}@mail.test`,
    verifiedAt: VERIFIED_AT,
    refusedAt: REFUSED_AT,
    phone: '+380671234567',
    chatId,
    linkedAt: LINKED_AT,
    locale: LOCALE.UK,
    changedAt: CHANGED_AT,
  });

  return id;
}

async function insertBareUser() {
  const id = uuidv7();

  await testDb.readRows(BARE_USER_SQL, { id });

  return id;
}

function find(userId) {
  return testDb.run(() => findNotifiedUser(userId));
}

describe('findNotifiedUser()', { skip: testDb.skip }, () => {
  before(() => up());

  test('reads every field notify() locks the user by, in its order and as the API names them: the contacts, the marks and the flags of the channels, the chat of Telegram as a number; then the moment of the last write to the row', async () => {
    const id = await insertFullUser({ chatId: CHAT_ID });
    const user = await find(id);

    assert.deepEqual(Object.keys(user), READ_FIELDS);
    assert.deepEqual(user, {
      id,
      email: `${id}@mail.test`,
      emailVerifiedAt: VERIFIED_AT,
      emailUndeliverableAt: REFUSED_AT,
      phone: '+380671234567',
      phoneVerifiedAt: VERIFIED_AT,
      telegramChatId: CHAT_ID,
      telegramLinkedAt: LINKED_AT,
      telegramUndeliverableAt: null,
      firstName: 'Anna',
      lastName: 'Kovalenko',
      locale: LOCALE.UK,
      timezone: 'Europe/Kyiv',
      isEmailMuted: true,
      isSmsMuted: false,
      isTelegramMuted: true,
      isPushMuted: true,
      avatarKey: null,
      status: USER_STATUS.ACTIVE,
      updatedAt: CHANGED_AT,
    });
  });

  test('reads a user as sign-in leaves one: no contact, no mark and no channel muted', async () => {
    const id = await insertBareUser();
    const user = await find(id);

    assert.deepEqual(Object.keys(user), READ_FIELDS);
    assert.ok(user.updatedAt instanceof Date);
    assert.deepEqual(
      [user.email, user.phone, user.telegramChatId, user.telegramUndeliverableAt, user.isEmailMuted, user.isSmsMuted, user.isTelegramMuted, user.isPushMuted],
      [null, null, null, null, false, false, false, false],
    );
  });

  test('gives null for the id of no user', async () => {
    assert.equal(await find(uuidv7()), null);
  });

  test('reads the row as it is now, never from a cache: a change written since the first read is in the next one, and the moment of the last write with it', async () => {
    const id = await insertFullUser();
    const first = await find(id);

    await testDb.readRows(MUTE_SQL, { id, status: USER_STATUS.BLOCKED });

    const second = await find(id);

    assert.deepEqual([first.isSmsMuted, first.phone !== null, first.status, first.updatedAt], [false, true, USER_STATUS.ACTIVE, CHANGED_AT]);
    assert.deepEqual([second.isSmsMuted, second.phone, second.phoneVerifiedAt, second.status], [true, null, null, USER_STATUS.BLOCKED]);
    assert.ok(second.updatedAt > CHANGED_AT, second.updatedAt.toISOString());
  });

  test('waits for no lock: a transaction beside it that holds the row of the user does not hold the read', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const id = await insertFullUser();

    await keeper.holdRow(TABLE.USERS, id);

    const user = await find(id);

    await keeper.release();

    assert.equal(user.id, id);
  });

  test('refuses with a TypeError an id that is no UUID, before any statement', async () => {
    const id = uuidv7();
    const wrongIds = [undefined, null, '', 'user-1', 42, id.toUpperCase(), { id }, [id]];
    const errors = await Promise.all(wrongIds.map((wrong) => rejectionOf(find(wrong))));

    errors.forEach((error) => assertTypeError(error, `${SIGNATURE} requires the UUID of a user`));
  });
});
