import { findDisallowedCollations, readStructure } from '#core/db/structure.js';
import { COLLATION } from '#enums/collation.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { MIGRATION_TYPE } from '#enums/migration-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createTestDb } from '#root/tests/helper/db.js';
import {
  bindMigrator,
  listTableNames,
  REPOSITORY_MIGRATIONS,
  REPOSITORY_SEEDS,
  REPOSITORY_TABLES,
} from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { parseStrictUtc } from '#utils/date.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

const { MACHINE, HUMAN } = COLLATION;
const { SEED } = MIGRATION_TYPE;

// Every text column of these tables: a name and a description are a text for a person, everything else
// a machine string or a contact.
const TEXT_COLLATIONS = Object.freeze({
  'users.email': MACHINE,
  'users.first_name': HUMAN,
  'users.last_name': HUMAN,
  'users.locale': MACHINE,
  'users.timezone': MACHINE,
  'users.avatar_key': MACHINE,
  'users.status': MACHINE,
  'user_identities.provider': MACHINE,
  'user_identities.provider_user_id': MACHINE,
  'user_identities.email': MACHINE,
  'user_identities.profile': MACHINE,
  'groups.slug': MACHINE,
  'groups.name': HUMAN,
  'groups.description': HUMAN,
  'group_scopes.scope': MACHINE,
  'audit_logs.action': MACHINE,
  'audit_logs.entity_type': MACHINE,
  'audit_logs.meta': MACHINE,
  'audit_logs.ip': MACHINE,
  'sessions.refresh_token_hash': MACHINE,
  'sessions.user_agent': MACHINE,
  'sessions.ip': MACHINE,
  'notifications.channel': MACHINE,
  'notifications.type': MACHINE,
  'notifications.payload': MACHINE,
  'notifications.dedup_key': MACHINE,
  'notifications.status': MACHINE,
  'notifications.last_error': MACHINE,
  'tasks.type': MACHINE,
  'tasks.payload': MACHINE,
  'tasks.dedup_key': MACHINE,
  'tasks.status': MACHINE,
  'tasks.last_error': MACHINE,
  'job_runs.job': MACHINE,
  'job_runs.status': MACHINE,
  'job_runs.result': MACHINE,
  'job_runs.error': MACHINE,
  'verification_codes.contact_type': MACHINE,
  'verification_codes.address_hash': MACHINE,
  'verification_codes.code_hash': MACHINE,
});

const ADMIN_GROUP = Object.freeze({
  slug: 'admin',
  name: 'Administrators',
  description: 'Full access to everything',
  is_superadmin: true,
  is_system: true,
});

// The table of the migrator keeps applied_at of its own.
const MIGRATOR_TABLE = '_migrations';
const MOMENT_CELLS = Object.freeze({ type: 'datetime(3)', nullable: 'NO', default: 'current_timestamp(3)' });
const TIMESTAMPS = Object.freeze({
  created_at: { ...MOMENT_CELLS, extra: '' },
  updated_at: { ...MOMENT_CELLS, extra: 'on update current_timestamp(3)' },
});

const LONG_AGO = '2000-01-01 00:00:00.000';
const LONG_AGO_UTC = '2000-01-01T00:00:00.000Z';

const FAR_AWAY = '2099-01-01 00:00:00.000';

const UNIQUE_EMAIL = Object.freeze({ kind: 'unique', constraint: 'uq_users_email' });
const FAILED_CHECK = Object.freeze({ name: 'DbError', code: 'ER_CONSTRAINT_FAILED' });
const UNKNOWN_PARENT = Object.freeze({ name: 'DbError', code: 'ER_NO_REFERENCED_ROW_2' });
const NULL_REFUSED = Object.freeze({ name: 'DbError', code: 'ER_BAD_NULL_ERROR' });

const {
  PENDING, PROCESSING, SENT, DONE, FAILED, CANCELLED,
} = OUTBOX_STATUS;

const OUTBOX_PAYLOAD = Object.freeze({ firstName: 'Anna' });
const UNIQUE_NOTIFICATION_KEY = Object.freeze({ kind: 'unique', constraint: 'uq_notifications_dedup_key' });
const UNIQUE_TASK_KEY = Object.freeze({ kind: 'unique', constraint: 'uq_tasks_dedup_key' });

const INSERT_NOTIFICATION_SQL = 'INSERT INTO notifications (id, user_id, channel, type, payload, dedup_key) VALUES (:id, :userId, :channel, :type, :payload, :dedupKey)';
const INSERT_TASK_SQL = 'INSERT INTO tasks (id, user_id, type, payload, dedup_key) VALUES (:id, :userId, :type, :payload, :dedupKey)';
const SET_STATUS_SQL = Object.freeze({
  notifications: 'UPDATE notifications SET status = :status WHERE id = :id',
  tasks: 'UPDATE tasks SET status = :status WHERE id = :id',
});

const UNIQUE_JOB_SLOT = Object.freeze({ kind: 'unique', constraint: 'uq_job_runs_job_slot' });
const INSERT_RUN_SQL = 'INSERT INTO job_runs (id, job, slot, status) VALUES (:id, :job, :slot, :status)';
const SLOT = '2026-11-29 03:10:00.000';
const SLOT_MS_LATER = '2026-11-29 03:10:00.001';
const RUN_RESULT = Object.freeze({ count: 3, isCapped: false, cursor: null });

const ACTOR_MIGRATION = Object.freeze({ id: '0009_audit_logs_actor', name: 'audit_logs_actor' });
const AVATAR_MIGRATION = Object.freeze({ id: '0010_users_avatar_key', name: 'users_avatar_key' });
const AVATAR_INDEX_MIGRATION = Object.freeze({ id: '0014_users_avatar_key_index', name: 'users_avatar_key_index' });
const CODES_MIGRATION = Object.freeze({ id: '0015_verification_codes', name: 'verification_codes' });
const UNDELIVERABLE_MIGRATION = Object.freeze({ id: '0016_users_email_undeliverable', name: 'users_email_undeliverable' });

const INSERT_CODE_SQL = `
  INSERT INTO verification_codes (id, user_id, contact_type, address_hash, code_hash, expires_at)
  VALUES (:id, :userId, :contactType, SHA2(:id, 256), SHA2(:userId, 256), :expiresAt)
`;

// users.email_undeliverable_at: the confirmed email the mail server has refused for good, and none until it does.
const UNDELIVERABLE_COLUMN = Object.freeze({
  type: 'datetime(3)',
  nullable: 'YES',
  default: 'NULL',
  comment: 'When the mail server refused the confirmed email for good; NULL once a delivery or a confirmation succeeds',
});

// users.avatar_key: a key of the storage, never a URL, and none until the user has an avatar.
const AVATAR_KEY_COLUMN = Object.freeze({
  type: 'varchar(64)',
  nullable: 'YES',
  collation: MACHINE,
  comment: 'The key of the avatar in the upload storage, not its URL: the URL follows the address of the app; NULL without an avatar',
});

// audit_logs.actor_id after 0009, and after its rollback.
const KEPT_ACTOR = Object.freeze({
  comment: 'The user who acted, kept once that user is deleted; NULL for the system',
  indexes: [['PRIMARY', 'id'], ['idx_audit_logs_entity', 'entity_type, entity_id']],
  foreignKeys: {},
});
const CLEARED_ACTOR = Object.freeze({
  comment: 'The user who acted; NULL for the system, and once that user is deleted',
  indexes: [['PRIMARY', 'id'], ['idx_audit_logs_actor', 'actor_id'], ['idx_audit_logs_entity', 'entity_type, entity_id']],
  foreignKeys: {
    fk_audit_logs_actor: {
      columns: 'actor_id', references: 'users.id', onUpdate: 'RESTRICT', onDelete: 'SET NULL',
    },
  },
});

const testDb = await createTestDb();
const { up, down, verify } = bindMigrator(testDb);

async function createUser(email = null) {
  const id = uuidv7();

  await testDb.readRows('INSERT INTO users (id, email) VALUES (:id, :email)', { id, email });

  return id;
}

async function createGroup(slug) {
  const id = uuidv7();

  await testDb.readRows('INSERT INTO groups (id, slug, name) VALUES (:id, :slug, :slug)', { id, slug });

  return id;
}

async function createSession(userId, hash) {
  const id = uuidv7();

  await testDb.readRows(
    'INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (:id, :userId, :hash, :expiresAt)',
    {
      id, userId, hash, expiresAt: FAR_AWAY,
    },
  );

  return id;
}

function deleteUser(id) {
  return testDb.readRows('DELETE FROM users WHERE id = :id', { id });
}

// "payload" is the text of the column, JSON for a row the code writes.
async function createNotification(userId, { dedupKey = null, payload = JSON.stringify(OUTBOX_PAYLOAD) } = {}) {
  const id = uuidv7();

  await testDb.readRows(INSERT_NOTIFICATION_SQL, {
    id,
    userId,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    type: NOTIFICATION_TYPE.USER_WELCOME,
    payload,
    dedupKey,
  });

  return id;
}

async function createTask(userId, { dedupKey = null, payload = JSON.stringify(OUTBOX_PAYLOAD) } = {}) {
  const id = uuidv7();

  await testDb.readRows(INSERT_TASK_SQL, {
    id,
    userId,
    type: TASK_TYPE.USER_PROVIDER_PICTURE,
    payload,
    dedupKey,
  });

  return id;
}

async function createCode(userId) {
  const id = uuidv7();

  await testDb.readRows(INSERT_CODE_SQL, {
    id,
    userId,
    contactType: CONTACT_TYPE.EMAIL,
    expiresAt: FAR_AWAY,
  });

  return id;
}

async function createRun({ job = JOB.SESSION_CLEANUP, slot = SLOT, status = JOB_RUN_STATUS.RUNNING } = {}) {
  const id = uuidv7();

  await testDb.readRows(INSERT_RUN_SQL, {
    id, job, slot, status,
  });

  return id;
}

function readIndexes({ indexes }) {
  return Object.entries(indexes).map(([name, { columns }]) => [name, columns]).toSorted();
}

// A record of what a user did to their own account: its entity tells the record apart whatever its actor becomes.
function recordOwnAction(userId) {
  return testDb.readRows("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (:userId, 'user.update', 'users', :userId)", { userId });
}

async function readActors() {
  const rows = await testDb.readRows('SELECT entity_id, actor_id FROM audit_logs');

  return Object.fromEntries(rows.map((row) => [row.entity_id, row.actor_id]));
}

function readGroups() {
  return testDb.readRows('SELECT slug, name, description, is_superadmin, is_system FROM groups ORDER BY slug');
}

async function readEmails(email) {
  const rows = await testDb.readRows('SELECT email FROM users WHERE email = :email', { email });

  return rows.map((row) => row.email);
}

function readOwnStructure() {
  return testDb.run(() => readStructure(testDb.name));
}

// The structure readStructure() keys by name has no prototype: the copy compares with a literal.
async function readActorColumn() {
  const { columns, indexes, foreignKeys } = (await readOwnStructure()).tables.audit_logs;

  return {
    comment: columns.actor_id.comment,
    indexes: Object.entries(indexes).map(([name, cells]) => [name, cells.columns]).toSorted(),
    foreignKeys: { ...foreignKeys },
  };
}

function readTextCollations({ tables }) {
  return Object.fromEntries(REPOSITORY_TABLES.flatMap((table) => Object.entries(tables[table].columns)
    .filter(([, cells]) => cells.collation !== null)
    .map(([column, cells]) => [`${table}.${column}`, cells.collation])));
}

describe('the migrations of the repository', { skip: testDb.skip }, () => {
  beforeEach(async () => {
    await testDb.reset();
    // A test database defaults to the machine collation: a table that names none would take it and pass the guard.
    await testDb.alterDatabase(`COLLATE ${HUMAN}`);
    await up();
  });

  test('build the tables of users and groups, and "verify" finds the database as they make it: every check and foreign key named, every collation allowed', async () => {
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length,
      differences: [],
      notes: [],
    });
  });

  test('pass the guard of collations: every text column has one of the two, every table defaults to the one of a machine string, a UUID column has none and a JSON column is text in that one', async () => {
    const structure = await readOwnStructure();
    const identities = structure.tables.user_identities;

    assert.deepEqual(findDisallowedCollations(structure), []);
    assert.deepEqual(pick(structure.tables.users.columns.id, ['type', 'collation']), { type: 'uuid', collation: null });
    assert.deepEqual(pick(identities.columns.profile, ['type', 'collation']), { type: 'longtext', collation: MACHINE });
    assert.deepEqual(identities.checks.profile, { level: 'Column', clause: 'json_valid(`profile`)' });
  });

  test('give every table created_at and updated_at, the second moved by the server on every change of the row', async () => {
    const { tables } = await readOwnStructure();

    Object.keys(tables).filter((table) => table !== MIGRATOR_TABLE).forEach((table) => {
      Object.entries(TIMESTAMPS).forEach(([column, cells]) => {
        const found = tables[table].columns[column];

        assert.deepEqual(found && pick(found, Object.keys(cells)), cells, `${table}.${column}`);
      });
    });
  });

  test('give a name and a description the collation of a text for a person, and every other text column the one of a machine string', async () => {
    assert.deepEqual(readTextCollations(await readOwnStructure()), TEXT_COLLATIONS);
  });

  test('keep josé@example.com and jose@example.com apart: both are written and each finds itself alone, the same one twice is refused, two users without an email are not', async () => {
    await createUser('jose@example.com');
    await createUser('josé@example.com');
    await createUser();
    await createUser();

    assert.deepEqual(await readEmails('jose@example.com'), ['jose@example.com']);
    assert.deepEqual(await readEmails('josé@example.com'), ['josé@example.com']);
    await assert.rejects(createUser('josé@example.com'), UNIQUE_EMAIL);
    assert.deepEqual(await testDb.readRows('SELECT COUNT(*) AS total FROM users WHERE email IS NULL'), [{ total: 2 }]);
  });

  test('find a person by a name in any case and without its accents, and a group by its slug only as it is spelled', async () => {
    const id = await createUser();

    await testDb.readRows('UPDATE users SET first_name = :firstName, last_name = :lastName WHERE id = :id', { id, firstName: 'José', lastName: 'Їжак' });
    await createGroup('editors');

    assert.deepEqual(
      await testDb.readRows('SELECT first_name, last_name FROM users WHERE first_name = :firstName AND last_name = :lastName', { firstName: 'JOSE', lastName: 'іжак' }),
      [{ first_name: 'José', last_name: 'Їжак' }],
    );
    assert.deepEqual(await testDb.readRows('SELECT slug FROM groups WHERE slug = :slug', { slug: 'Editors' }), []);
  });

  test('take a status only as active or blocked, spelled so: ACTIVE and an unknown one are refused by the check, and a new user is active', async () => {
    const id = await createUser();

    function setStatus(status) {
      return testDb.readRows('UPDATE users SET status = :status WHERE id = :id', { id, status });
    }

    assert.deepEqual(await testDb.readRows('SELECT status FROM users'), [{ status: USER_STATUS.ACTIVE }]);

    await setStatus(USER_STATUS.BLOCKED);

    await assert.rejects(setStatus('ACTIVE'), FAILED_CHECK);
    await assert.rejects(setStatus('active '), FAILED_CHECK);
    await assert.rejects(setStatus('deleted'), FAILED_CHECK);
    await assert.rejects(testDb.readRows("INSERT INTO users (id, status) VALUES (:id, 'ACTIVE')", { id: uuidv7() }), FAILED_CHECK);
    assert.deepEqual(await testDb.readRows('SELECT status FROM users'), [{ status: USER_STATUS.BLOCKED }]);
  });

  test('let an account of a provider belong to one user: a user may have several, and the provider with the id there is unique', async () => {
    const [first, second] = await Promise.all([createUser(), createUser()]);

    function link(userId, provider) {
      return testDb.readRows("INSERT INTO user_identities (user_id, provider, provider_user_id) VALUES (:userId, :provider, '1001')", { userId, provider });
    }

    await link(first, 'google');
    await link(first, 'telegram');

    await assert.rejects(link(second, 'google'), { kind: 'unique', constraint: 'uq_user_identities_provider_user' });
    assert.deepEqual(await testDb.readRows('SELECT COUNT(*) AS total FROM user_identities WHERE user_id = :first', { first }), [{ total: 2 }]);
  });

  test('keep on an identity whether its provider has confirmed its email: an identity written without the flag has it unconfirmed, and NULL is refused', async () => {
    const userId = await createUser();
    const { tables } = await readOwnStructure();

    await testDb.readRows("INSERT INTO user_identities (user_id, provider, provider_user_id, email) VALUES (:userId, 'google', 'sub-1', 'anna@example.com')", { userId });

    assert.deepEqual(pick(tables.user_identities.columns.is_email_verified, ['type', 'nullable', 'default']), { type: 'tinyint(1)', nullable: 'NO', default: '0' });
    assert.deepEqual(await testDb.readRows('SELECT email, is_email_verified FROM user_identities WHERE user_id = :userId', { userId }), [{ email: 'anna@example.com', is_email_verified: false }]);
    await assert.rejects(testDb.readRows('UPDATE user_identities SET is_email_verified = NULL WHERE user_id = :userId', { userId }), { name: 'DbError', code: 'ER_BAD_NULL_ERROR' });
  });

  test('delete a user for real with their identities and memberships, and leave a membership they have granted with no one as its granter: the cascade does not move its updated_at', async () => {
    const [admin, member] = await Promise.all([createUser(), createUser()]);
    const group = await createGroup('editors');

    await testDb.readRows("INSERT INTO user_identities (user_id, provider, provider_user_id) VALUES (:admin, 'google', 'sub-1')", { admin });
    await testDb.readRows('INSERT INTO user_groups (user_id, group_id, granted_by) VALUES (:admin, :group, NULL), (:member, :group, :admin)', { admin, member, group });
    await testDb.readRows('UPDATE user_groups SET updated_at = :moment', { moment: LONG_AGO });
    await deleteUser(admin);

    assert.deepEqual(await testDb.readRows('SELECT COUNT(*) AS total FROM user_identities'), [{ total: 0 }]);
    assert.deepEqual(await testDb.readRows('SELECT user_id, group_id, granted_by, updated_at FROM user_groups'), [{
      user_id: member, group_id: group, granted_by: null, updated_at: parseStrictUtc(LONG_AGO_UTC),
    }]);
  });

  test('keep the audit of a deleted user with that user as its actor: the delete leaves the record as it was, its updated_at too', async () => {
    const actor = await createUser();

    await testDb.readRows("INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (:actor, 'user.block', 'users', :actor)", { actor });
    await testDb.readRows('UPDATE audit_logs SET updated_at = :moment', { moment: LONG_AGO });
    await deleteUser(actor);

    assert.deepEqual(await testDb.readRows('SELECT actor_id, action, entity_id, updated_at FROM audit_logs'), [{
      actor_id: actor, action: 'user.block', entity_id: actor, updated_at: parseStrictUtc(LONG_AGO_UTC),
    }]);
  });

  test('take the foreign key and the index off the actor of a record in 0009, so that a record keeps an actor who is no user; its rollback sets such an actor to NULL, brings both back as the migrations before it make them, and a later delete clears the actor again', async () => {
    const [deleted, kept] = await Promise.all([createUser(), createUser()]);
    const stranger = uuidv7();

    await recordOwnAction(deleted);
    await recordOwnAction(kept);
    await recordOwnAction(stranger);
    await deleteUser(deleted);

    assert.deepEqual(await readActorColumn(), KEPT_ACTOR);
    assert.deepEqual(await readActors(), { [deleted]: deleted, [kept]: kept, [stranger]: stranger });

    assert.deepEqual(await down({ names: [ACTOR_MIGRATION.name] }), { files: [`${ACTOR_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(await readActorColumn(), CLEARED_ACTOR);
    assert.deepEqual(await readActors(), { [deleted]: null, [kept]: kept, [stranger]: null });
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length,
      differences: [],
      notes: [`not applied, and so not compared: ${ACTOR_MIGRATION.id}`],
    });

    await deleteUser(kept);

    assert.deepEqual(await readActors(), { [deleted]: null, [kept]: null, [stranger]: null });
    await assert.rejects(recordOwnAction(uuidv7()), UNKNOWN_PARENT);
  });

  test('keep the avatar of a user in 0010 as the key of its file, next to the time zone and none for a new user; its rollback takes the column off, and nothing else of the table', async () => {
    const id = await createUser();
    const key = `${uuidv7()}.webp`;
    const { columns, columnOrder } = (await readOwnStructure()).tables.users;

    assert.deepEqual(pick(columns.avatar_key, Object.keys(AVATAR_KEY_COLUMN)), AVATAR_KEY_COLUMN);
    assert.equal(columnOrder[columnOrder.indexOf('timezone') + 1], 'avatar_key');
    assert.deepEqual(await testDb.readRows('SELECT avatar_key FROM users WHERE id = :id', { id }), [{ avatar_key: null }]);

    await testDb.readRows('UPDATE users SET avatar_key = :key WHERE id = :id', { id, key });

    assert.deepEqual(await testDb.readRows('SELECT avatar_key FROM users WHERE id = :id', { id }), [{ avatar_key: key }]);
    assert.deepEqual(await down({ names: [AVATAR_MIGRATION.name] }), { files: [`${AVATAR_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual((await readOwnStructure()).tables.users.columnOrder, columnOrder.filter((column) => column !== 'avatar_key'));
    assert.deepEqual(await testDb.readRows('SELECT id FROM users'), [{ id }]);
  });

  test('index the users by the key of their avatar in 0014, for the storage cleanup that asks which keys of a batch a user still names; its rollback takes that index off, and nothing else', async () => {
    assert.deepEqual(readIndexes((await readOwnStructure()).tables.users), [
      ['PRIMARY', 'id'],
      ['idx_users_avatar_key', 'avatar_key'],
      ['uq_users_email', 'email'],
    ]);
    assert.deepEqual(await down({ names: [AVATAR_INDEX_MIGRATION.name] }), { files: [`${AVATAR_INDEX_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(readIndexes((await readOwnStructure()).tables.users), [['PRIMARY', 'id'], ['uq_users_email', 'email']]);
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length,
      differences: [],
      notes: [`not applied, and so not compared: ${AVATAR_INDEX_MIGRATION.id}`],
    });
  });

  test('keep in 0016 when the mail server refused the confirmed email of a user for good, right after its confirmation and none for a new user; its rollback takes the column off, and nothing else of the table', async () => {
    const email = 'anna@example.com';
    const id = await createUser(email);
    const { columns, columnOrder } = (await readOwnStructure()).tables.users;

    function readMark() {
      return testDb.readRows('SELECT email_undeliverable_at FROM users WHERE id = :id', { id });
    }

    assert.deepEqual(pick(columns.email_undeliverable_at, Object.keys(UNDELIVERABLE_COLUMN)), UNDELIVERABLE_COLUMN);
    assert.equal(columnOrder[columnOrder.indexOf('email_verified_at') + 1], 'email_undeliverable_at');
    assert.deepEqual(await readMark(), [{ email_undeliverable_at: null }]);

    await testDb.readRows('UPDATE users SET email_undeliverable_at = :moment WHERE id = :id', { id, moment: LONG_AGO });

    assert.deepEqual(await readMark(), [{ email_undeliverable_at: parseStrictUtc(LONG_AGO_UTC) }]);
    assert.deepEqual(await down({ names: [UNDELIVERABLE_MIGRATION.name] }), { files: [`${UNDELIVERABLE_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual((await readOwnStructure()).tables.users.columnOrder, columnOrder.filter((column) => column !== 'email_undeliverable_at'));
    assert.deepEqual(await testDb.readRows('SELECT id, email FROM users'), [{ id, email }]);
  });

  test('make a session live, not of dev mode and active since its sign-in', async () => {
    const user = await createUser();
    const id = await createSession(user, 'ab'.repeat(32));
    const [session] = await testDb.readRows('SELECT started_at, rotated_at, revoked_at, user_agent, ip, is_dev FROM sessions WHERE id = :id', { id });

    assert.ok(session.started_at instanceof Date);
    assert.deepEqual(session, {
      started_at: session.started_at,
      rotated_at: session.started_at,
      revoked_at: null,
      user_agent: null,
      ip: null,
      is_dev: false,
    });
  });

  test('delete the sessions of a user with the user, and no session of another', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);

    await createSession(deleted, 'aa'.repeat(32));
    await createSession(deleted, 'bb'.repeat(32));
    await createSession(other, 'cc'.repeat(32));
    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id FROM sessions'), [{ user_id: other }]);
  });

  test('index the sessions of a user by nothing but the user: what a refresh changes must not be in the index of the foreign key', async () => {
    const { tables } = await readOwnStructure();

    assert.equal(tables.sessions.indexes.idx_sessions_user.columns, 'user_id');
  });

  test('index a session by nothing that a refresh writes but its end: no statement looks a session up by its hash', async () => {
    const { tables } = await readOwnStructure();

    assert.deepEqual(
      Object.entries(tables.sessions.indexes).map(([name, { columns }]) => [name, columns]).toSorted(),
      [['PRIMARY', 'id'], ['idx_sessions_expires', 'expires_at'], ['idx_sessions_user', 'user_id']],
    );
  });

  test('delete a group with its scopes and memberships, and leave its members', async () => {
    const user = await createUser();
    const group = await createGroup('editors');

    await testDb.readRows("INSERT INTO group_scopes (group_id, scope) VALUES (:group, 'users:read'), (:group, 'users:write')", { group });
    await testDb.readRows('INSERT INTO user_groups (user_id, group_id) VALUES (:user, :group)', { user, group });
    await testDb.readRows('DELETE FROM groups WHERE id = :group', { group });

    assert.deepEqual(
      await testDb.readRows('SELECT (SELECT COUNT(*) FROM group_scopes) AS scopes, (SELECT COUNT(*) FROM user_groups) AS memberships, (SELECT COUNT(*) FROM users) AS users'),
      [{ scopes: 0, memberships: 0, users: 1 }],
    );
  });

  test('make a notification pending, due at once, never tried, held by no claim and neither sent nor read, and a task alike, not done and about no user when it names none', async () => {
    const userId = await createUser();
    const notificationId = await createNotification(userId);
    const taskId = await createTask(null);
    const [notification] = await testDb.readRows(
      'SELECT payload, dedup_key, status, attempts, next_attempt_at, claim_token, sent_at, read_at, last_error, created_at FROM notifications WHERE id = :notificationId',
      { notificationId },
    );
    const [task] = await testDb.readRows(
      'SELECT user_id, payload, dedup_key, status, attempts, next_attempt_at, claim_token, done_at, last_error, created_at FROM tasks WHERE id = :taskId',
      { taskId },
    );

    assert.ok(notification.created_at instanceof Date);
    assert.ok(task.created_at instanceof Date);
    assert.deepEqual(notification, {
      payload: OUTBOX_PAYLOAD,
      dedup_key: null,
      status: PENDING,
      attempts: 0,
      next_attempt_at: notification.created_at,
      claim_token: null,
      sent_at: null,
      read_at: null,
      last_error: null,
      created_at: notification.created_at,
    });
    assert.deepEqual(task, {
      user_id: null,
      payload: OUTBOX_PAYLOAD,
      dedup_key: null,
      status: PENDING,
      attempts: 0,
      next_attempt_at: task.created_at,
      claim_token: null,
      done_at: null,
      last_error: null,
      created_at: task.created_at,
    });
  });

  test('take a status of a notification only as pending, processing, sent, failed or cancelled, and one of a task with done in place of sent, each spelled so', async () => {
    const userId = await createUser();
    const ids = { notifications: await createNotification(userId), tasks: await createTask(userId) };

    function setStatus(table, status) {
      return testDb.readRows(SET_STATUS_SQL[table], { id: ids[table], status });
    }

    await mapSeries([PROCESSING, SENT, FAILED, CANCELLED, PENDING], (status) => setStatus('notifications', status));
    await mapSeries([PROCESSING, DONE, FAILED, CANCELLED, PENDING], (status) => setStatus('tasks', status));

    await assert.rejects(setStatus('notifications', DONE), FAILED_CHECK);
    await assert.rejects(setStatus('tasks', SENT), FAILED_CHECK);
    await mapSeries(Object.keys(ids), (table) => mapSeries(['PENDING', 'pending ', 'queued'], (status) => assert.rejects(setStatus(table, status), FAILED_CHECK)));
    assert.deepEqual(
      await testDb.readRows('SELECT (SELECT status FROM notifications) AS notification, (SELECT status FROM tasks) AS task'),
      [{ notification: PENDING, task: PENDING }],
    );
  });

  test('keep one notification and one task for a key of dedup, and any number of rows without one: a notification and a task of the same key never meet', async () => {
    const userId = await createUser();
    const dedupKey = `welcome:${userId}:email`;

    await createNotification(userId, { dedupKey });
    await createTask(userId, { dedupKey });
    await Promise.all([createNotification(userId), createNotification(userId), createTask(userId), createTask(null)]);

    await assert.rejects(createNotification(userId, { dedupKey }), UNIQUE_NOTIFICATION_KEY);
    await assert.rejects(createTask(null, { dedupKey }), UNIQUE_TASK_KEY);
    assert.deepEqual(
      await testDb.readRows('SELECT (SELECT COUNT(*) FROM notifications) AS notifications, (SELECT COUNT(*) FROM tasks) AS tasks'),
      [{ notifications: 3, tasks: 3 }],
    );
  });

  test('delete the notifications and the tasks of a user with the user, leave a task about no user and the rows of another, and take no row of a user who is not there', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);

    await Promise.all([createNotification(deleted), createNotification(other), createTask(deleted), createTask(other), createTask(null)]);
    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id FROM notifications'), [{ user_id: other }]);
    assert.deepEqual(await testDb.readRows('SELECT user_id FROM tasks ORDER BY user_id IS NULL'), [{ user_id: other }, { user_id: null }]);
    await assert.rejects(createNotification(deleted), UNKNOWN_PARENT);
    await assert.rejects(createTask(deleted), UNKNOWN_PARENT);
    await assert.rejects(createNotification(null), NULL_REFUSED);
  });

  test('take a payload only as JSON: a text that is not JSON and NULL are refused', async () => {
    const userId = await createUser();

    await assert.rejects(createNotification(userId, { payload: '{"firstName":' }), FAILED_CHECK);
    await assert.rejects(createTask(userId, { payload: 'not json' }), FAILED_CHECK);
    await assert.rejects(createNotification(userId, { payload: null }), NULL_REFUSED);
    await assert.rejects(createTask(userId, { payload: null }), NULL_REFUSED);
  });

  test('index the rows of the worker by their status and the moment they are due, a notification by its user and channel for the inbox and a task by its user for its foreign key, and each by its key of dedup', async () => {
    const { tables } = await readOwnStructure();

    assert.deepEqual(readIndexes(tables.notifications), [
      ['PRIMARY', 'id'],
      ['idx_notifications_inbox', 'user_id, channel, created_at'],
      ['idx_notifications_ready', 'status, next_attempt_at'],
      ['uq_notifications_dedup_key', 'dedup_key'],
    ]);
    assert.deepEqual(readIndexes(tables.tasks), [
      ['PRIMARY', 'id'],
      ['idx_tasks_ready', 'status, next_attempt_at'],
      ['idx_tasks_user', 'user_id'],
      ['uq_tasks_dedup_key', 'dedup_key'],
    ]);
  });

  test('take a status of a run only as running, done, failed or skipped, each spelled so: the statuses of the outbox are not among them', async () => {
    const id = await createRun();

    function setStatus(status) {
      return testDb.readRows('UPDATE job_runs SET status = :status WHERE id = :id', { id, status });
    }

    await mapSeries([JOB_RUN_STATUS.DONE, JOB_RUN_STATUS.FAILED, JOB_RUN_STATUS.SKIPPED, JOB_RUN_STATUS.RUNNING], (status) => setStatus(status));
    await mapSeries(['RUNNING', 'running ', 'pending', 'cancelled'], (status) => assert.rejects(setStatus(status), FAILED_CHECK));
    assert.deepEqual(await testDb.readRows('SELECT status FROM job_runs'), [{ status: JOB_RUN_STATUS.RUNNING }]);
  });

  test('decide a slot of a job once, whatever the status of the second row: the job a millisecond later and another job of the slot are slots of their own', async () => {
    await createRun();
    await createRun({ slot: SLOT_MS_LATER });
    await createRun({ job: JOB.TASK_CLEANUP });

    await assert.rejects(createRun({ status: JOB_RUN_STATUS.SKIPPED }), UNIQUE_JOB_SLOT);
    assert.deepEqual(await testDb.readRows('SELECT COUNT(*) AS total FROM job_runs'), [{ total: 3 }]);
  });

  test('make a run with no start, deadline, end, result or error until they are written, and take its result only as JSON', async () => {
    const id = await createRun();

    function setResult(result) {
      return testDb.readRows('UPDATE job_runs SET result = :result WHERE id = :id', { id, result });
    }

    assert.deepEqual(
      await testDb.readRows('SELECT started_at, deadline_at, finished_at, result, error FROM job_runs WHERE id = :id', { id }),
      [{
        started_at: null, deadline_at: null, finished_at: null, result: null, error: null,
      }],
    );
    await assert.rejects(setResult('{"count":'), FAILED_CHECK);
    await setResult(JSON.stringify(RUN_RESULT));
    assert.deepEqual(await testDb.readRows('SELECT result FROM job_runs WHERE id = :id', { id }), [{ result: RUN_RESULT }]);
  });

  test('index a run by its job and slot, unique, by its status for the runs under way and by its slot for the cleanup', async () => {
    const { tables } = await readOwnStructure();

    assert.deepEqual(readIndexes(tables.job_runs), [
      ['PRIMARY', 'id'],
      ['idx_job_runs_slot', 'slot'],
      ['idx_job_runs_status', 'status'],
      ['uq_job_runs_job_slot', 'job, slot'],
    ]);
  });

  test('make a code of 0015 untried and not used when it is written, keep the codes of a deleted user without the user and touch no code of another, and take none for a user who is not there', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);
    const id = await createCode(deleted);
    const otherId = await createCode(other);

    const [code] = await testDb.readRows('SELECT attempts, used_at, created_at FROM verification_codes WHERE id = :id', { id });

    assert.ok(code.created_at instanceof Date);
    assert.deepEqual(code, { attempts: 0, used_at: null, created_at: code.created_at });

    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id FROM verification_codes WHERE id = :id', { id }), [{ user_id: null }]);
    assert.deepEqual(await testDb.readRows('SELECT user_id FROM verification_codes WHERE id = :id', { id: otherId }), [{ user_id: other }]);
    await assert.rejects(createCode(deleted), UNKNOWN_PARENT);
  });

  test('index a code by its user and by the mailbox it went to, each with the moment it was sent, and by that moment alone for the cleanup; the rollback of 0015 drops the table, and nothing else', async () => {
    const { verification_codes: codes } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(codes), [
      ['PRIMARY', 'id'],
      ['idx_verification_codes_address', 'address_hash, created_at'],
      ['idx_verification_codes_created', 'created_at'],
      ['idx_verification_codes_user', 'user_id, created_at'],
    ]);
    assert.deepEqual({ ...codes.foreignKeys }, {
      fk_verification_codes_user: {
        columns: 'user_id', references: 'users.id', onUpdate: 'RESTRICT', onDelete: 'SET NULL',
      },
    });
    assert.deepEqual(await down({ names: [CODES_MIGRATION.name] }), { files: [`${CODES_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => table !== TABLE.VERIFICATION_CODES)].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 1,
      differences: [],
      notes: [`not applied, and so not compared: ${CODES_MIGRATION.id}`],
    });
  });

  test('give a row written without an id a UUIDv7 and the moment of its writing, and move updated_at when the row changes', async () => {
    await testDb.readRows("INSERT INTO groups (slug, name) VALUES ('editors', 'Editors')");

    const [created] = await testDb.readRows('SELECT id, created_at, updated_at FROM groups');

    await testDb.readRows('UPDATE groups SET updated_at = :moment', { moment: LONG_AGO });
    await testDb.readRows("UPDATE groups SET name = 'Editors of the site'");

    const [changed] = await testDb.readRows('SELECT updated_at FROM groups');

    assert.equal(uuidVersion(created.id), 7);
    assert.ok(created.created_at instanceof Date);
    assert.deepEqual(created.updated_at, created.created_at);
    assert.ok(changed.updated_at >= created.created_at, 'updated_at is the moment of the change');
  });
});

describe('the seed of the repository', { skip: testDb.skip }, () => {
  beforeEach(async () => {
    await testDb.reset();
    await up();
  });

  test('makes the system group admin with full access, and neither a user nor a scope', async () => {
    assert.deepEqual(await up({ type: SEED }), { files: REPOSITORY_SEEDS.map((id) => `${id}.up.sql`), isDryRun: false, ahead: [] });
    assert.deepEqual(await readGroups(), [ADMIN_GROUP]);
    assert.deepEqual(
      await testDb.readRows('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM group_scopes) AS scopes'),
      [{ users: 0, scopes: 0 }],
    );
  });

  test('may run again over its own group: one group stays, its full access comes back, and its name and description stay as they were changed', async () => {
    await up({ type: SEED });
    await testDb.readRows("UPDATE groups SET name = 'Адміністратори', description = NULL, is_superadmin = FALSE, is_system = FALSE WHERE slug = 'admin'");
    await testDb.readRows("DELETE FROM _migrations WHERE type = 'seed'");
    await up({ type: SEED });

    assert.deepEqual(await readGroups(), [{ ...ADMIN_GROUP, name: 'Адміністратори', description: null }]);
  });

  test('is rolled back with its group, after which the migrations roll back to an empty database', async () => {
    await up({ type: SEED });

    assert.deepEqual(await down({ type: SEED }), { files: REPOSITORY_SEEDS.map((id) => `${id}.down.sql`), isDryRun: false });
    assert.deepEqual(await readGroups(), []);
    assert.deepEqual((await down()).files, REPOSITORY_MIGRATIONS.toReversed().map((id) => `${id}.down.sql`));
    assert.deepEqual(await listTableNames(testDb), ['_migrations']);
  });
});
