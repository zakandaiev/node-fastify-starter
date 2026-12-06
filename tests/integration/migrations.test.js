import { findDisallowedCollations, readStructure } from '#core/db/structure.js';
import { PUSH_TOKEN_MAX_LENGTH } from '#core/notification/push-subscription.js';
import { OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH } from '#core/outbox/index.js';
import { COLLATION } from '#enums/collation.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { MIGRATION_TYPE } from '#enums/migration-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createTestDb } from '#root/tests/helper/db.js';
import {
  assertFitsVarchar,
  bindMigrator,
  listTableNames,
  REPOSITORY_MIGRATIONS,
  REPOSITORY_SEEDS,
  REPOSITORY_TABLES,
} from '#root/tests/helper/migration.js';
import { mapSeries } from '#utils/async.js';
import { parseStrictUtc } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import { pick } from '#utils/object.js';
import { PHONE_E164_MAX_LENGTH } from '#utils/string.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

const { MACHINE, HUMAN } = COLLATION;
const { SEED } = MIGRATION_TYPE;

// Every text column of these tables: a name and a description are a text for a person, everything else
// a machine string or a contact.
const TEXT_COLLATIONS = Object.freeze({
  'users.email': MACHINE,
  'users.phone': MACHINE,
  'users.telegram_link_hash': MACHINE,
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
  'notifications.provider': MACHINE,
  'notifications.provider_message_id': MACHINE,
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
  'sign_in_codes.code_hash': MACHINE,
  'sign_in_codes.code_challenge': MACHINE,
  'api_keys.name': HUMAN,
  'api_keys.key_hash': MACHINE,
  'api_key_scopes.scope': MACHINE,
  'push_subscriptions.provider': MACHINE,
  'push_subscriptions.token': MACHINE,
  'push_subscriptions.token_hash': MACHINE,
  'push_subscriptions.p256dh': MACHINE,
  'push_subscriptions.auth': MACHINE,
  'push_subscriptions.vapid_key_hash': MACHINE,
  'provider_tokens.client_id': MACHINE,
  'provider_tokens.refresh_token': MACHINE,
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
const PHONE_MIGRATION = Object.freeze({ id: '0017_users_phone', name: 'users_phone' });
const DELIVERY_MIGRATION = Object.freeze({ id: '0018_notifications_delivery', name: 'notifications_delivery' });
const TELEGRAM_MIGRATION = Object.freeze({ id: '0019_users_telegram', name: 'users_telegram' });
const MUTED_MIGRATION = Object.freeze({ id: '0020_users_notification_settings', name: 'users_notification_settings' });
const SIGN_IN_CODES_MIGRATION = Object.freeze({ id: '0021_sign_in_codes', name: 'sign_in_codes' });

const INSERT_CODE_SQL = `
  INSERT INTO verification_codes (id, user_id, contact_type, address_hash, code_hash, expires_at)
  VALUES (:id, :userId, :contactType, SHA2(:id, 256), SHA2(:userId, 256), :expiresAt)
`;

const INSERT_SIGN_IN_CODE_SQL = `
  INSERT INTO sign_in_codes (user_id, code_hash, code_challenge, expires_at)
  VALUES (:userId, SHA2(:code, 256), :codeChallenge, :expiresAt)
`;

// The challenge of RFC 7636, Appendix B: 43 characters of base64url, the whole column.
const CODE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const UNIQUE_CODE_HASH = Object.freeze({ kind: 'unique', constraint: 'uq_sign_in_codes_code_hash' });

const API_KEYS_MIGRATION = Object.freeze({ id: '0022_api_keys', name: 'api_keys' });
const API_KEY_SCOPES_MIGRATION = Object.freeze({ id: '0023_api_key_scopes', name: 'api_key_scopes' });
const AUDIT_API_KEY_MIGRATION = Object.freeze({ id: '0024_audit_logs_api_key', name: 'audit_logs_api_key' });

const INSERT_API_KEY_SQL = 'INSERT INTO api_keys (id, user_id, name, key_hash) VALUES (:id, :userId, :name, SHA2(:key, 256))';
const INSERT_API_KEY_SCOPE_SQL = 'INSERT INTO api_key_scopes (api_key_id, scope) VALUES (:apiKeyId, :scope)';
const UNIQUE_KEY_HASH = Object.freeze({ kind: 'unique', constraint: 'uq_api_keys_key_hash' });
const DUPLICATE_ROW = Object.freeze({ name: 'DbError', code: 'ER_DUP_ENTRY' });
const API_KEY_NAME = 'Nightly import';

const PUSH_SUBSCRIPTIONS_MIGRATION = Object.freeze({ id: '0025_push_subscriptions', name: 'push_subscriptions' });
const PUSH_MUTED_MIGRATION = Object.freeze({ id: '0026_users_push_muted', name: 'users_push_muted' });
const WEB_PUSH_MIGRATION = Object.freeze({ id: '0027_push_subscriptions_web_push', name: 'push_subscriptions_web_push' });

const INSERT_PUSH_SUBSCRIPTION_SQL = `
  INSERT INTO push_subscriptions (user_id, session_id, provider, token, token_hash)
  VALUES (:userId, :sessionId, :provider, :token, SHA2(:token, 256))
`;
const UNIQUE_PUSH_SESSION = Object.freeze({ kind: 'unique', constraint: 'uq_push_subscriptions_session' });
const UNIQUE_PUSH_TOKEN = Object.freeze({ kind: 'unique', constraint: 'uq_push_subscriptions_token_hash' });

// push_subscriptions: the session a device registered under, the provider it is registered with and its token, whole and
// as the hash that keeps it once.
const PUSH_SUBSCRIPTION_COLUMNS = Object.freeze({
  session_id: Object.freeze({ type: 'uuid', nullable: 'NO' }),
  provider: Object.freeze({ type: 'varchar(16)', nullable: 'NO' }),
  token: Object.freeze({ type: `varchar(${PUSH_TOKEN_MAX_LENGTH})`, nullable: 'NO' }),
  token_hash: Object.freeze({ type: 'varchar(64)', nullable: 'NO' }),
});

// push_subscriptions in 0027: the keys of a subscription of Web Push and the hash of the public key of the app it was
// made for, none of them for FCM, and a token that is the endpoint of Web Push too.
const NULLABLE_MACHINE_TEXT = Object.freeze({ nullable: 'YES', default: 'NULL', collation: MACHINE });
const WEB_PUSH_COLUMNS = Object.freeze({
  p256dh: Object.freeze({
    ...NULLABLE_MACHINE_TEXT,
    type: 'varchar(87)',
    comment: 'The public key of the browser a push of Web Push is encrypted to, in base64url; NULL for FCM',
  }),
  auth: Object.freeze({
    ...NULLABLE_MACHINE_TEXT,
    type: 'varchar(22)',
    comment: 'The secret of the browser a push of Web Push is encrypted with, in base64url; NULL for FCM',
  }),
  vapid_key_hash: Object.freeze({
    ...NULLABLE_MACHINE_TEXT,
    type: 'varchar(64)',
    comment: 'SHA-256, in hex, of the public key of the app the browser subscribed with: its push service refuses a push signed with another; NULL for FCM',
  }),
});
const FCM_TOKEN_COMMENT = 'What the provider knows the device by, its registration token';
const PUSH_TOKEN_COMMENT = 'What the provider knows the device by: the registration token of FCM, the endpoint of Web Push';

// The keys of RFC 8291, Appendix A: those a browser gives as it subscribes, and the public key of the application server.
const WEB_PUSH_KEYS = Object.freeze({
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
});
const WEB_PUSH_APP_KEY = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const WEB_PUSH_ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABmExampleEndpointOfABrowser';
const WEB_PUSH_PROVIDER = 'webpush';
const INSERT_WEB_PUSH_SUBSCRIPTION_SQL = `
  INSERT INTO push_subscriptions (user_id, session_id, provider, token, token_hash, p256dh, auth, vapid_key_hash)
  VALUES (:userId, :sessionId, :provider, :token, SHA2(:token, 256), :p256dh, :auth, :vapidKeyHash)
`;

const PROVIDER_TOKENS_MIGRATION = Object.freeze({ id: '0028_provider_tokens', name: 'provider_tokens' });

const INSERT_IDENTITY_SQL = 'INSERT INTO user_identities (id, user_id, provider, provider_user_id) VALUES (:id, :userId, :provider, :subject)';
const INSERT_PROVIDER_TOKEN_SQL = 'INSERT INTO provider_tokens (identity_id, client_id, refresh_token) VALUES (:identityId, :clientId, :refreshToken)';
const UNIQUE_PROVIDER_TOKEN = Object.freeze({ kind: 'unique', constraint: 'uq_provider_tokens_identity_client' });
const TOKEN_PROVIDER = 'apple';

// The clients a provider issues a grant to: the site signs in with its services id, an app of iOS with its bundle id.
const SITE_CLIENT_ID = 'com.example.web';
const APP_CLIENT_ID = 'com.example.app';

// provider_tokens: the identity a grant was issued to, the client it was issued to and the refresh token of the grant.
const PROVIDER_TOKEN_COLUMNS = Object.freeze({
  identity_id: Object.freeze({ type: 'uuid', nullable: 'NO' }),
  client_id: Object.freeze({
    type: 'varchar(255)',
    nullable: 'NO',
    collation: MACHINE,
    comment: 'The client the provider issued the token to, which its revocation names: the site or an app',
  }),
  refresh_token: Object.freeze({
    type: 'varchar(1024)',
    nullable: 'NO',
    collation: MACHINE,
    comment: 'The refresh token of the last sign-in of the identity through this client',
  }),
});

// audit_logs.api_key_id: the key a record was written by, kept as actor_id is once the key is deleted.
const AUDIT_API_KEY_COLUMN = Object.freeze({
  type: 'uuid',
  nullable: 'YES',
  default: 'NULL',
  comment: 'The API key the actor acted by, kept once the key is deleted; NULL for a session and for the system',
});

// users.email_undeliverable_at: the confirmed email the mail server has refused for good, and none until it does.
const UNDELIVERABLE_COLUMN = Object.freeze({
  type: 'datetime(3)',
  nullable: 'YES',
  default: 'NULL',
  comment: 'When the mail server refused the confirmed email for good; NULL once a delivery or a confirmation succeeds',
});

const NULLABLE_MOMENT = Object.freeze({ type: 'datetime(3)', nullable: 'YES', default: 'NULL' });

// users.phone and users.phone_verified_at: the longest number E.164 allows, kept only once a code confirms it.
const PHONE_COLUMNS = Object.freeze({
  phone: Object.freeze({
    type: `varchar(${PHONE_E164_MAX_LENGTH})`,
    nullable: 'YES',
    default: 'NULL',
    collation: MACHINE,
    comment: 'E.164 with its "+", written only once a code confirms it: no query finds a user by it, and two accounts may hold one number',
  }),
  phone_verified_at: NULLABLE_MOMENT,
});

// The provider that took a notification and the id it gave it, and the moments its reports tell.
const DELIVERY_COLUMNS = Object.freeze({
  provider: Object.freeze({
    type: 'varchar(32)',
    nullable: 'YES',
    default: 'NULL',
    collation: MACHINE,
    comment: 'The provider that took the message of a channel with providers; NULL for the others and until it is sent',
  }),
  provider_message_id: Object.freeze({
    type: `varchar(${OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH})`,
    nullable: 'YES',
    default: 'NULL',
    collation: MACHINE,
    comment: 'The id the provider gave the message, for its support and console',
  }),
  delivered_at: Object.freeze({ ...NULLABLE_MOMENT, comment: 'When a delivery report of the provider said the message reached its recipient' }),
  undelivered_at: Object.freeze({ ...NULLABLE_MOMENT, comment: 'When a delivery report of the provider said the message never reached its recipient' }),
});

const PHONE = '+380671234567';

// users.telegram_*: the private chat a deep link linked, when it was linked and when the user blocked the bot, and the
// hash and the end of the one deep link that is current.
const TELEGRAM_COLUMNS = Object.freeze({
  telegram_chat_id: Object.freeze({
    type: 'bigint(20)',
    nullable: 'YES',
    default: 'NULL',
    comment: 'The private chat of the user with the bot, whose id is the id of their Telegram account; NULL until a deep link links one',
  }),
  telegram_linked_at: Object.freeze({ ...NULLABLE_MOMENT, comment: 'When the chat was linked' }),
  telegram_undeliverable_at: Object.freeze({ ...NULLABLE_MOMENT, comment: 'When the user blocked the bot in the chat; NULL once they unblock it or link a chat again' }),
  telegram_link_hash: Object.freeze({
    type: 'varchar(64)',
    nullable: 'YES',
    default: 'NULL',
    collation: MACHINE,
    comment: 'SHA-256, in hex, of the token of the one deep link that is current; NULL once it links a chat or a new one replaces it',
  }),
  telegram_link_expires_at: Object.freeze({ ...NULLABLE_MOMENT, comment: 'When the deep link stops linking a chat' }),
});
const TELEGRAM_INDEXES = Object.freeze([['uq_users_telegram_chat_id', 'telegram_chat_id'], ['uq_users_telegram_link_hash', 'telegram_link_hash']]);
const CHAT_ID_CHECK = Object.freeze({ level: 'Column', clause: '`telegram_chat_id` > 0' });
const UNIQUE_CHAT = Object.freeze({ kind: 'unique', constraint: 'uq_users_telegram_chat_id' });
const UNIQUE_LINK = Object.freeze({ kind: 'unique', constraint: 'uq_users_telegram_link_hash' });
const NO_TELEGRAM = Object.freeze(Object.fromEntries(Object.keys(TELEGRAM_COLUMNS).map((column) => [column, null])));
const CHAT_ID_COLUMN = 'telegram_chat_id';

// The id of a private chat is the id of the Telegram user, of up to 52 bits: above 32 of them, and still a safe integer.
const CHAT_ID = 2 ** 52 - 1;
const LINK_HASH = 'ab'.repeat(32);

// users.is_*_muted: the channels the notifications a user may silence skip, none for a new user.
const MUTED_CELLS = Object.freeze({ type: 'tinyint(1)', nullable: 'NO', default: '0' });
const MUTED_COLUMNS = Object.freeze({
  is_email_muted: Object.freeze({ ...MUTED_CELLS, comment: 'The notifications the user may silence skip email' }),
  is_sms_muted: Object.freeze({ ...MUTED_CELLS, comment: 'The notifications the user may silence skip SMS' }),
  is_telegram_muted: Object.freeze({ ...MUTED_CELLS, comment: 'The notifications the user may silence skip Telegram' }),
});

// users.is_push_muted: the channel of push, muted in 0026 as those of 0020 are.
const PUSH_MUTED_COLUMN = 'is_push_muted';
const PUSH_MUTED_CELLS = Object.freeze({ ...MUTED_CELLS, comment: 'The notifications the user may silence skip push' });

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

// A code is a text of the test: the row keeps its hash, as the exchange finds it.
async function createSignInCode(userId, code = uuidv7()) {
  await testDb.readRows(INSERT_SIGN_IN_CODE_SQL, {
    userId,
    code,
    codeChallenge: CODE_CHALLENGE,
    expiresAt: FAR_AWAY,
  });

  return code;
}

// A key is a text of the test: the row keeps its hash, as the check of a request finds it.
async function createApiKey(userId, key = uuidv7()) {
  const id = uuidv7();

  await testDb.readRows(INSERT_API_KEY_SQL, {
    id,
    userId,
    name: API_KEY_NAME,
    key,
  });

  return { id, key };
}

function addApiKeyScope(apiKeyId, scope) {
  return testDb.readRows(INSERT_API_KEY_SCOPE_SQL, { apiKeyId, scope });
}

// A token is a text of the test: the row keeps it with its hash, as a registration writes them.
function createPushSubscription(userId, sessionId, token = uuidv7()) {
  return testDb.readRows(INSERT_PUSH_SUBSCRIPTION_SQL, {
    userId,
    sessionId,
    provider: NOTIFICATION_PROVIDER.FCM,
    token,
  });
}

async function readPushSessions(userId) {
  const rows = await testDb.readRows('SELECT session_id FROM push_subscriptions WHERE user_id = :userId ORDER BY session_id', { userId });

  return rows.map((row) => row.session_id);
}

async function createIdentity(userId) {
  const id = uuidv7();

  await testDb.readRows(INSERT_IDENTITY_SQL, {
    id, userId, provider: TOKEN_PROVIDER, subject: id,
  });

  return id;
}

// A token is a text of the test: the row keeps it whole, as its revocation sends it.
function createProviderToken(identityId, clientId, refreshToken = uuidv7()) {
  return testDb.readRows(INSERT_PROVIDER_TOKEN_SQL, { identityId, clientId, refreshToken });
}

async function readTokenClients(identityId) {
  const rows = await testDb.readRows('SELECT client_id FROM provider_tokens WHERE identity_id = :identityId ORDER BY client_id', { identityId });

  return rows.map((row) => row.client_id);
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

// The cells of each column the expected ones name, as a test compares them.
function readCells(columns, expected) {
  return Object.fromEntries(Object.entries(expected).map(([column, cells]) => [column, columns[column] && pick(columns[column], Object.keys(cells))]));
}

function readColumnsAfter(columnOrder, column, count) {
  const start = columnOrder.indexOf(column) + 1;

  return columnOrder.slice(start, start + count);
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

  test('keep the avatar of a user in 0010 as the key of its file, after the time zone and the muted channels of 0020 and 0026, and none for a new user; its rollback takes the column off, and nothing else of the table', async () => {
    const id = await createUser();
    const key = `${uuidv7()}.webp`;
    const { columns, columnOrder } = (await readOwnStructure()).tables.users;

    assert.deepEqual(pick(columns.avatar_key, Object.keys(AVATAR_KEY_COLUMN)), AVATAR_KEY_COLUMN);
    assert.deepEqual(readColumnsAfter(columnOrder, 'timezone', 5), [...Object.keys(MUTED_COLUMNS), PUSH_MUTED_COLUMN, 'avatar_key']);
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
      ...TELEGRAM_INDEXES,
    ]);
    assert.deepEqual(await down({ names: [AVATAR_INDEX_MIGRATION.name] }), { files: [`${AVATAR_INDEX_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(readIndexes((await readOwnStructure()).tables.users), [['PRIMARY', 'id'], ['uq_users_email', 'email'], ...TELEGRAM_INDEXES]);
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

  test('keep in 0017 the phone of a user in E.164 and when a code confirmed it, right after the undeliverable mark of the email and none for a new user; no index takes it, so two users may hold one number; its rollback takes both columns off, and nothing else of the table', async () => {
    const email = 'anna@example.com';
    const first = await createUser(email);
    const second = await createUser();
    const { users } = (await readOwnStructure()).tables;

    function readPhones() {
      return testDb.readRows('SELECT id, phone, phone_verified_at FROM users ORDER BY id');
    }

    assert.deepEqual(readCells(users.columns, PHONE_COLUMNS), PHONE_COLUMNS);
    assert.deepEqual(readColumnsAfter(users.columnOrder, 'email_undeliverable_at', 2), Object.keys(PHONE_COLUMNS));
    assert.deepEqual(await readPhones(), [first, second].map((id) => ({ id, phone: null, phone_verified_at: null })));

    await testDb.readRows('UPDATE users SET phone = :phone, phone_verified_at = :moment', { phone: PHONE, moment: LONG_AGO });

    assert.deepEqual(await readPhones(), [first, second].map((id) => ({ id, phone: PHONE, phone_verified_at: parseStrictUtc(LONG_AGO_UTC) })));
    assert.deepEqual(await down({ names: [PHONE_MIGRATION.name] }), { files: [`${PHONE_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.users;

    assert.deepEqual(rolledBack.columnOrder, users.columnOrder.filter((column) => !Object.hasOwn(PHONE_COLUMNS, column)));
    assert.deepEqual(readIndexes(rolledBack), readIndexes(users));
    assert.deepEqual(await testDb.readRows('SELECT id, email FROM users ORDER BY id'), [{ id: first, email }, { id: second, email: null }]);
  });

  test('keep in 0018 the provider that took a notification and the id it gave it, right after its channel, and when a report said it reached its recipient or never will, right after sent_at; none for a new row, and no index of them: a report finds its row by its id; its rollback takes the four columns off, and nothing else of the table', async () => {
    const userId = await createUser();
    const id = await createNotification(userId);
    const { notifications } = (await readOwnStructure()).tables;
    const messageId = `SM${'0'.repeat(32)}`;

    function readDelivery() {
      return testDb.readRows('SELECT provider, provider_message_id, delivered_at, undelivered_at FROM notifications WHERE id = :id', { id });
    }

    assert.deepEqual(readCells(notifications.columns, DELIVERY_COLUMNS), DELIVERY_COLUMNS);
    assert.deepEqual(readColumnsAfter(notifications.columnOrder, 'channel', 2), ['provider', 'provider_message_id']);
    assert.deepEqual(readColumnsAfter(notifications.columnOrder, 'sent_at', 2), ['delivered_at', 'undelivered_at']);
    assert.deepEqual(await readDelivery(), [{
      provider: null, provider_message_id: null, delivered_at: null, undelivered_at: null,
    }]);

    await testDb.readRows(
      'UPDATE notifications SET provider = :provider, provider_message_id = :messageId, delivered_at = :moment WHERE id = :id',
      {
        id, provider: NOTIFICATION_PROVIDER.TWILIO, messageId, moment: LONG_AGO,
      },
    );

    assert.deepEqual(await readDelivery(), [{
      provider: NOTIFICATION_PROVIDER.TWILIO, provider_message_id: messageId, delivered_at: parseStrictUtc(LONG_AGO_UTC), undelivered_at: null,
    }]);
    assert.deepEqual(await down({ names: [DELIVERY_MIGRATION.name] }), { files: [`${DELIVERY_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.notifications;

    assert.deepEqual(rolledBack.columnOrder, notifications.columnOrder.filter((column) => !Object.hasOwn(DELIVERY_COLUMNS, column)));
    assert.deepEqual(readIndexes(rolledBack), readIndexes(notifications));
    assert.deepEqual(await testDb.readRows('SELECT id, user_id, status FROM notifications'), [{ id, user_id: userId, status: PENDING }]);
  });

  test('keep in 0019 the private chat of Telegram a deep link linked, when it was linked and when the user blocked the bot, and the hash and the end of the one deep link that is current, right after the phone and none for a new user; its rollback takes the five columns, their check and their two indexes off, and nothing else of the table', async () => {
    const email = 'anna@example.com';
    const [first, second] = await mapSeries([email, null], (address) => createUser(address));
    const { users } = (await readOwnStructure()).tables;

    function readTelegram() {
      return testDb.readRows(`SELECT id, ${Object.keys(TELEGRAM_COLUMNS).join(', ')} FROM users ORDER BY id`);
    }

    assert.deepEqual(readCells(users.columns, TELEGRAM_COLUMNS), TELEGRAM_COLUMNS);
    assert.deepEqual(readColumnsAfter(users.columnOrder, 'phone_verified_at', 5), Object.keys(TELEGRAM_COLUMNS));
    TELEGRAM_INDEXES.forEach(([name, columns]) => assert.deepEqual(pick(users.indexes[name], ['columns', 'unique']), { columns, unique: 'YES' }, name));
    assert.deepEqual(users.checks[CHAT_ID_COLUMN], CHAT_ID_CHECK);
    assert.deepEqual(await readTelegram(), [first, second].map((id) => ({ id, ...NO_TELEGRAM })));

    await testDb.readRows(
      'UPDATE users SET telegram_chat_id = :chatId, telegram_linked_at = :moment, telegram_undeliverable_at = :moment, telegram_link_hash = :hash, telegram_link_expires_at = :moment WHERE id = :id',
      {
        id: first, chatId: CHAT_ID, hash: LINK_HASH, moment: LONG_AGO,
      },
    );

    const moment = parseStrictUtc(LONG_AGO_UTC);

    assert.deepEqual(await readTelegram(), [
      {
        id: first,
        telegram_chat_id: CHAT_ID,
        telegram_linked_at: moment,
        telegram_undeliverable_at: moment,
        telegram_link_hash: LINK_HASH,
        telegram_link_expires_at: moment,
      },
      { id: second, ...NO_TELEGRAM },
    ]);
    assert.deepEqual(await down({ names: [TELEGRAM_MIGRATION.name] }), { files: [`${TELEGRAM_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.users;

    assert.deepEqual(rolledBack.columnOrder, users.columnOrder.filter((column) => !Object.hasOwn(TELEGRAM_COLUMNS, column)));
    assert.deepEqual(readIndexes(rolledBack), [['PRIMARY', 'id'], ['idx_users_avatar_key', 'avatar_key'], ['uq_users_email', 'email']]);
    assert.deepEqual(Object.keys(rolledBack.checks).toSorted(), Object.keys(users.checks).filter((name) => name !== CHAT_ID_COLUMN).toSorted());
    assert.deepEqual(await testDb.readRows('SELECT id, email FROM users ORDER BY id'), [{ id: first, email }, { id: second, email: null }]);
  });

  test('link a chat of Telegram to one account alone, by a positive id, and a deep link to one user alone, in 0019: any number of users have neither', async () => {
    const [linked, other, bare] = await mapSeries([1, 2, 3], () => createUser());

    function setChat(id, chatId) {
      return testDb.readRows('UPDATE users SET telegram_chat_id = :chatId WHERE id = :id', { id, chatId });
    }

    function setLink(id, hash) {
      return testDb.readRows('UPDATE users SET telegram_link_hash = :hash WHERE id = :id', { id, hash });
    }

    await setChat(linked, CHAT_ID);
    await setLink(linked, LINK_HASH);

    await assert.rejects(setChat(other, CHAT_ID), UNIQUE_CHAT);
    await assert.rejects(setLink(other, LINK_HASH), UNIQUE_LINK);
    await mapSeries([0, -1, -CHAT_ID], (chatId) => assert.rejects(setChat(other, chatId), FAILED_CHECK));
    await setChat(other, 1);
    assert.deepEqual(
      await testDb.readRows('SELECT id, telegram_chat_id, telegram_link_hash FROM users ORDER BY id'),
      [
        { id: linked, telegram_chat_id: CHAT_ID, telegram_link_hash: LINK_HASH },
        { id: other, telegram_chat_id: 1, telegram_link_hash: null },
        { id: bare, telegram_chat_id: null, telegram_link_hash: null },
      ],
    );
  });

  test('keep in 0020 whether a user muted email, SMS and Telegram, right after the time zone and none muted for a new user, never NULL; its rollback takes the three columns off, and nothing else of the table', async () => {
    const id = await createUser();
    const { users } = (await readOwnStructure()).tables;
    const columns = Object.keys(MUTED_COLUMNS);

    function readMuted() {
      return testDb.readRows(`SELECT ${columns.join(', ')} FROM users WHERE id = :id`, { id });
    }

    assert.deepEqual(readCells(users.columns, MUTED_COLUMNS), MUTED_COLUMNS);
    assert.deepEqual(readColumnsAfter(users.columnOrder, 'timezone', 3), columns);
    assert.deepEqual(await readMuted(), [{ is_email_muted: false, is_sms_muted: false, is_telegram_muted: false }]);

    await testDb.readRows('UPDATE users SET is_sms_muted = TRUE WHERE id = :id', { id });

    assert.deepEqual(await readMuted(), [{ is_email_muted: false, is_sms_muted: true, is_telegram_muted: false }]);
    await mapSeries(columns, (column) => assert.rejects(testDb.readRows(`UPDATE users SET ${column} = NULL WHERE id = :id`, { id }), NULL_REFUSED, column));
    assert.deepEqual(await down({ names: [MUTED_MIGRATION.name] }), { files: [`${MUTED_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.users;

    assert.deepEqual(rolledBack.columnOrder, users.columnOrder.filter((column) => !Object.hasOwn(MUTED_COLUMNS, column)));
    assert.deepEqual(readIndexes(rolledBack), readIndexes(users));
    assert.deepEqual(await testDb.readRows('SELECT id FROM users'), [{ id }]);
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

  test('keep in 0021 a sign-in code by the hash of its code, unique, and the whole challenge of the app, with a UUIDv7 and the moment of its writing; delete the codes of a user with the user and no code of another, and take none for a user who is not there', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);
    const code = await createSignInCode(deleted);

    await createSignInCode(other);

    const [row] = await testDb.readRows('SELECT id, code_hash, code_challenge, created_at FROM sign_in_codes WHERE user_id = :userId', { userId: deleted });

    assert.equal(uuidVersion(row.id), 7);
    assert.ok(row.created_at instanceof Date);
    assert.deepEqual(pick(row, ['code_hash', 'code_challenge']), { code_hash: sha256(code), code_challenge: CODE_CHALLENGE });
    await assert.rejects(createSignInCode(other, code), UNIQUE_CODE_HASH);

    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id FROM sign_in_codes'), [{ user_id: other }]);
    await assert.rejects(createSignInCode(deleted), UNKNOWN_PARENT);
    await assert.rejects(createSignInCode(null), NULL_REFUSED);
  });

  test('index a sign-in code by its hash, unique, by its user for the foreign key, and by its end for the cleanup; the rollback of 0021 drops the table, and nothing else', async () => {
    const { sign_in_codes: codes } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(codes), [
      ['PRIMARY', 'id'],
      ['idx_sign_in_codes_expires', 'expires_at'],
      ['idx_sign_in_codes_user', 'user_id'],
      ['uq_sign_in_codes_code_hash', 'code_hash'],
    ]);
    assert.deepEqual({ ...codes.foreignKeys }, {
      fk_sign_in_codes_user: {
        columns: 'user_id', references: 'users.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
    });
    assert.deepEqual(await down({ names: [SIGN_IN_CODES_MIGRATION.name] }), { files: [`${SIGN_IN_CODES_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => table !== TABLE.SIGN_IN_CODES)].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 1,
      differences: [],
      notes: [`not applied, and so not compared: ${SIGN_IN_CODES_MIGRATION.id}`],
    });
  });

  test('keep in 0022 an API key by the hash of its key, unique, with its name, a UUIDv7, the moment of its writing and no use yet; delete the keys of a user with the user and no key of another, and take none for a user who is not there', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);
    const { id, key } = await createApiKey(deleted);

    await createApiKey(other);

    const [row] = await testDb.readRows('SELECT id, name, key_hash, last_used_at, created_at FROM api_keys WHERE user_id = :userId', { userId: deleted });

    assert.equal(uuidVersion(row.id), 7);
    assert.ok(row.created_at instanceof Date);
    assert.deepEqual(pick(row, ['id', 'name', 'key_hash', 'last_used_at']), {
      id, name: API_KEY_NAME, key_hash: sha256(key), last_used_at: null,
    });
    await assert.rejects(createApiKey(other, key), UNIQUE_KEY_HASH);

    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id FROM api_keys'), [{ user_id: other }]);
    await assert.rejects(createApiKey(deleted), UNKNOWN_PARENT);
    await assert.rejects(createApiKey(null), NULL_REFUSED);
  });

  test('index an API key by its hash, unique, and by its user with the moment of its making for the list, the cap and the foreign key, and by nothing a touch writes; the rollback of 0022 with 0023, which refers to it, drops both tables, and nothing else', async () => {
    const { api_keys: keys } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(keys), [
      ['PRIMARY', 'id'],
      ['idx_api_keys_user', 'user_id, created_at'],
      ['uq_api_keys_key_hash', 'key_hash'],
    ]);
    assert.deepEqual({ ...keys.foreignKeys }, {
      fk_api_keys_user: {
        columns: 'user_id', references: 'users.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
    });
    assert.deepEqual(await down({ names: [API_KEY_SCOPES_MIGRATION.name, API_KEYS_MIGRATION.name] }), {
      files: [`${API_KEY_SCOPES_MIGRATION.id}.down.sql`, `${API_KEYS_MIGRATION.id}.down.sql`],
      isDryRun: false,
    });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => ![TABLE.API_KEYS, TABLE.API_KEY_SCOPES].includes(table))].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 2,
      differences: [],
      notes: [`not applied, and so not compared: ${API_KEYS_MIGRATION.id}, ${API_KEY_SCOPES_MIGRATION.id}`],
    });
  });

  test('keep in 0023 each scope of an API key once, and delete them with the key, also with a key that goes with its user; its rollback drops the table, and nothing else', async () => {
    const userId = await createUser();
    const [first, second] = await mapSeries([1, 2], () => createApiKey(userId));

    await addApiKeyScope(first.id, 'users:read');
    await addApiKeyScope(first.id, 'groups:read');
    await addApiKeyScope(second.id, 'users:read');

    await assert.rejects(addApiKeyScope(first.id, 'users:read'), DUPLICATE_ROW);
    await assert.rejects(addApiKeyScope(uuidv7(), 'users:read'), UNKNOWN_PARENT);

    await testDb.readRows('DELETE FROM api_keys WHERE id = :id', { id: first.id });

    assert.deepEqual(await testDb.readRows('SELECT api_key_id, scope FROM api_key_scopes'), [{ api_key_id: second.id, scope: 'users:read' }]);

    await deleteUser(userId);

    assert.deepEqual(await testDb.readRows('SELECT COUNT(*) AS total FROM api_key_scopes'), [{ total: 0 }]);

    const { api_key_scopes: scopes } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(scopes), [['PRIMARY', 'api_key_id, scope']]);
    assert.deepEqual({ ...scopes.foreignKeys }, {
      fk_api_key_scopes_api_key: {
        columns: 'api_key_id', references: 'api_keys.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
    });
    assert.deepEqual(await down({ names: [API_KEY_SCOPES_MIGRATION.name] }), { files: [`${API_KEY_SCOPES_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => table !== TABLE.API_KEY_SCOPES)].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 1,
      differences: [],
      notes: [`not applied, and so not compared: ${API_KEY_SCOPES_MIGRATION.id}`],
    });
  });

  test('keep in 0024 the API key a record was written by, right after its actor and none for a record without one, kept once the key is deleted; no index and no foreign key take it; its rollback takes the column off, and nothing else of the table', async () => {
    const userId = await createUser();
    const { id } = await createApiKey(userId);
    const { audit_logs: audits } = (await readOwnStructure()).tables;

    await testDb.readRows("INSERT INTO audit_logs (actor_id, api_key_id, action, entity_type, entity_id) VALUES (:userId, :id, 'user.block', 'users', :userId)", { userId, id });
    await recordOwnAction(userId);
    await testDb.readRows('DELETE FROM api_keys WHERE id = :id', { id });

    assert.deepEqual(readCells(audits.columns, { api_key_id: AUDIT_API_KEY_COLUMN }), { api_key_id: AUDIT_API_KEY_COLUMN });
    assert.deepEqual(readColumnsAfter(audits.columnOrder, 'actor_id', 1), ['api_key_id']);
    assert.deepEqual(readIndexes(audits), KEPT_ACTOR.indexes);
    assert.deepEqual({ ...audits.foreignKeys }, {});
    assert.deepEqual(await testDb.readRows('SELECT action, api_key_id FROM audit_logs ORDER BY id'), [
      { action: 'user.block', api_key_id: id },
      { action: 'user.update', api_key_id: null },
    ]);
    assert.deepEqual(await down({ names: [AUDIT_API_KEY_MIGRATION.name] }), { files: [`${AUDIT_API_KEY_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.audit_logs;

    assert.deepEqual(rolledBack.columnOrder, audits.columnOrder.filter((column) => column !== 'api_key_id'));
    assert.deepEqual(readIndexes(rolledBack), readIndexes(audits));
    assert.deepEqual(await testDb.readRows('SELECT action, actor_id FROM audit_logs ORDER BY id'), [
      { action: 'user.block', actor_id: userId },
      { action: 'user.update', actor_id: userId },
    ]);
  });

  test('keep in 0025 a device of a session with its provider and its whole token, by the hash of the token, with a UUIDv7 and the moment of its writing; one device for a session, a token for one session alone, and none for a session that is not there', async () => {
    const [userId, other] = await Promise.all([createUser(), createUser()]);
    const [taken, free] = await mapSeries(['aa', 'bb'], (pair) => createSession(userId, pair.repeat(32)));
    const otherSession = await createSession(other, 'cc'.repeat(32));
    const token = 'A'.repeat(PUSH_TOKEN_MAX_LENGTH);

    await createPushSubscription(userId, taken, token);

    const [row] = await testDb.readRows('SELECT id, provider, token, token_hash, created_at FROM push_subscriptions WHERE session_id = :taken', { taken });
    const { push_subscriptions: devices } = (await readOwnStructure()).tables;

    assert.equal(uuidVersion(row.id), 7);
    assert.ok(row.created_at instanceof Date);
    assert.deepEqual(pick(row, ['provider', 'token', 'token_hash']), { provider: NOTIFICATION_PROVIDER.FCM, token, token_hash: sha256(token) });
    assert.deepEqual(readCells(devices.columns, PUSH_SUBSCRIPTION_COLUMNS), PUSH_SUBSCRIPTION_COLUMNS);
    assertFitsVarchar(Object.values(NOTIFICATION_PROVIDER), devices.columns.provider);

    await assert.rejects(createPushSubscription(userId, taken), UNIQUE_PUSH_SESSION);
    await assert.rejects(createPushSubscription(other, otherSession, token), UNIQUE_PUSH_TOKEN);
    await assert.rejects(createPushSubscription(userId, uuidv7()), UNKNOWN_PARENT);
    await assert.rejects(createPushSubscription(userId, null), NULL_REFUSED);
    await createPushSubscription(userId, free);
    assert.deepEqual(await readPushSessions(userId), [taken, free].toSorted());
  });

  test('delete in 0025 the device of a session with the session and the devices of a user with the user, and no device of another', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);
    const [ended, kept] = await mapSeries(['aa', 'bb'], (pair) => createSession(deleted, pair.repeat(32)));
    const otherSession = await createSession(other, 'cc'.repeat(32));

    await mapSeries([[deleted, ended], [deleted, kept], [other, otherSession]], ([userId, sessionId]) => createPushSubscription(userId, sessionId));
    await testDb.readRows('DELETE FROM sessions WHERE id = :ended', { ended });

    assert.deepEqual(await readPushSessions(deleted), [kept]);

    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT user_id, session_id FROM push_subscriptions'), [{ user_id: other, session_id: otherSession }]);
  });

  test('index a device by its session and by the hash of its token, each unique, and by its user for the read of a send and the foreign key; the rollback of 0025 with 0027, which alters it, drops the table, and nothing else', async () => {
    const { push_subscriptions: devices } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(devices), [
      ['PRIMARY', 'id'],
      ['idx_push_subscriptions_user', 'user_id'],
      ['uq_push_subscriptions_session', 'session_id'],
      ['uq_push_subscriptions_token_hash', 'token_hash'],
    ]);
    assert.deepEqual({ ...devices.foreignKeys }, {
      fk_push_subscriptions_user: {
        columns: 'user_id', references: 'users.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
      fk_push_subscriptions_session: {
        columns: 'session_id', references: 'sessions.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
    });
    assert.deepEqual(await down({ names: [WEB_PUSH_MIGRATION.name, PUSH_SUBSCRIPTIONS_MIGRATION.name] }), {
      files: [`${WEB_PUSH_MIGRATION.id}.down.sql`, `${PUSH_SUBSCRIPTIONS_MIGRATION.id}.down.sql`],
      isDryRun: false,
    });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => table !== TABLE.PUSH_SUBSCRIPTIONS)].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 1,
      differences: [],
      notes: [`not applied, and so not compared: ${PUSH_SUBSCRIPTIONS_MIGRATION.id}, ${WEB_PUSH_MIGRATION.id}`],
    });
  });

  test('keep in 0026 whether a user muted push, right after the muted channels of 0020, none muted for a new user and never NULL; its rollback takes the column off, and nothing else of the table', async () => {
    const id = await createUser();
    const { users } = (await readOwnStructure()).tables;

    function readMuted() {
      return testDb.readRows(`SELECT ${PUSH_MUTED_COLUMN} FROM users WHERE id = :id`, { id });
    }

    assert.deepEqual(readCells(users.columns, { [PUSH_MUTED_COLUMN]: PUSH_MUTED_CELLS }), { [PUSH_MUTED_COLUMN]: PUSH_MUTED_CELLS });
    assert.deepEqual(readColumnsAfter(users.columnOrder, 'is_telegram_muted', 1), [PUSH_MUTED_COLUMN]);
    assert.deepEqual(await readMuted(), [{ [PUSH_MUTED_COLUMN]: false }]);

    await testDb.readRows(`UPDATE users SET ${PUSH_MUTED_COLUMN} = TRUE WHERE id = :id`, { id });

    assert.deepEqual(await readMuted(), [{ [PUSH_MUTED_COLUMN]: true }]);
    await assert.rejects(testDb.readRows(`UPDATE users SET ${PUSH_MUTED_COLUMN} = NULL WHERE id = :id`, { id }), NULL_REFUSED);
    assert.deepEqual(await down({ names: [PUSH_MUTED_MIGRATION.name] }), { files: [`${PUSH_MUTED_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.users;

    assert.deepEqual(rolledBack.columnOrder, users.columnOrder.filter((column) => column !== PUSH_MUTED_COLUMN));
    assert.deepEqual(readIndexes(rolledBack), readIndexes(users));
    assert.deepEqual(await testDb.readRows('SELECT id FROM users'), [{ id }]);
  });

  test('keep in 0027 the keys of a subscription of Web Push and the hash of the key of the app it was made for, right after the hash of the token, none of them for FCM, and name the endpoint in the comment of the token; its rollback takes the three columns off and gives the token its comment back, and nothing else of the table', async () => {
    const userId = await createUser();
    const [fcmSession, webSession] = await mapSeries(['aa', 'bb'], (pair) => createSession(userId, pair.repeat(32)));
    const vapidKeyHash = sha256(WEB_PUSH_APP_KEY);
    const { push_subscriptions: devices } = (await readOwnStructure()).tables;

    await createPushSubscription(userId, fcmSession);
    await testDb.readRows(INSERT_WEB_PUSH_SUBSCRIPTION_SQL, {
      userId,
      sessionId: webSession,
      provider: WEB_PUSH_PROVIDER,
      token: WEB_PUSH_ENDPOINT,
      ...WEB_PUSH_KEYS,
      vapidKeyHash,
    });

    assert.deepEqual(readCells(devices.columns, WEB_PUSH_COLUMNS), WEB_PUSH_COLUMNS);
    assert.deepEqual(readColumnsAfter(devices.columnOrder, 'token_hash', 3), Object.keys(WEB_PUSH_COLUMNS));
    assert.equal(devices.columns.token.comment, PUSH_TOKEN_COMMENT);
    assert.deepEqual(await testDb.readRows('SELECT session_id, p256dh, auth, vapid_key_hash FROM push_subscriptions ORDER BY session_id'), [
      {
        session_id: fcmSession, p256dh: null, auth: null, vapid_key_hash: null,
      },
      {
        session_id: webSession, p256dh: WEB_PUSH_KEYS.p256dh, auth: WEB_PUSH_KEYS.auth, vapid_key_hash: vapidKeyHash,
      },
    ]);
    assert.deepEqual(await down({ names: [WEB_PUSH_MIGRATION.name] }), { files: [`${WEB_PUSH_MIGRATION.id}.down.sql`], isDryRun: false });

    const rolledBack = (await readOwnStructure()).tables.push_subscriptions;

    assert.deepEqual(rolledBack.columnOrder, devices.columnOrder.filter((column) => !Object.hasOwn(WEB_PUSH_COLUMNS, column)));
    assert.deepEqual(pick(rolledBack.columns.token, ['type', 'nullable', 'collation', 'comment']), {
      ...pick(devices.columns.token, ['type', 'nullable', 'collation']),
      comment: FCM_TOKEN_COMMENT,
    });
    assert.deepEqual(readIndexes(rolledBack), readIndexes(devices));
    assert.deepEqual(await readPushSessions(userId), [fcmSession, webSession].toSorted());
  });

  test('keep in 0028 the refresh token of an identity for each client its provider issued one to, whole, with a UUIDv7 and the moment of its writing; the same client of an identity twice is refused, another client of it and that client of another identity are not, and none is kept for an identity that is not there', async () => {
    const userId = await createUser();
    const [identityId, otherIdentityId] = await mapSeries([1, 2], () => createIdentity(userId));
    const refreshToken = uuidv7();

    await createProviderToken(identityId, SITE_CLIENT_ID, refreshToken);

    const [row] = await testDb.readRows('SELECT id, client_id, refresh_token, created_at FROM provider_tokens WHERE identity_id = :identityId', { identityId });
    const { provider_tokens: tokens } = (await readOwnStructure()).tables;

    assert.equal(uuidVersion(row.id), 7);
    assert.ok(row.created_at instanceof Date);
    assert.deepEqual(pick(row, ['client_id', 'refresh_token']), { client_id: SITE_CLIENT_ID, refresh_token: refreshToken });
    assert.deepEqual(readCells(tokens.columns, PROVIDER_TOKEN_COLUMNS), PROVIDER_TOKEN_COLUMNS);

    await assert.rejects(createProviderToken(identityId, SITE_CLIENT_ID), UNIQUE_PROVIDER_TOKEN);
    await assert.rejects(createProviderToken(uuidv7(), SITE_CLIENT_ID), UNKNOWN_PARENT);
    await assert.rejects(createProviderToken(null, SITE_CLIENT_ID), NULL_REFUSED);
    await createProviderToken(identityId, APP_CLIENT_ID);
    await createProviderToken(otherIdentityId, SITE_CLIENT_ID);
    assert.deepEqual(await readTokenClients(identityId), [APP_CLIENT_ID, SITE_CLIENT_ID]);
    assert.deepEqual(await readTokenClients(otherIdentityId), [SITE_CLIENT_ID]);
  });

  test('delete in 0028 the tokens of an identity with the identity, and those of a user with the user through their identities, and no token of another', async () => {
    const [deleted, other] = await Promise.all([createUser(), createUser()]);
    const [unlinked, kept] = await mapSeries([1, 2], () => createIdentity(deleted));
    const otherIdentityId = await createIdentity(other);

    await mapSeries(
      [[unlinked, SITE_CLIENT_ID], [unlinked, APP_CLIENT_ID], [kept, SITE_CLIENT_ID], [otherIdentityId, SITE_CLIENT_ID]],
      ([identityId, clientId]) => createProviderToken(identityId, clientId),
    );
    await testDb.readRows('DELETE FROM user_identities WHERE id = :unlinked', { unlinked });

    assert.deepEqual(await readTokenClients(unlinked), []);
    assert.deepEqual(await readTokenClients(kept), [SITE_CLIENT_ID]);

    await deleteUser(deleted);

    assert.deepEqual(await testDb.readRows('SELECT identity_id, client_id FROM provider_tokens'), [{ identity_id: otherIdentityId, client_id: SITE_CLIENT_ID }]);
  });

  test('index a token by its identity and client, unique, which serves the foreign key to user_identities, and by nothing else; the rollback of 0028 drops the table, and nothing else', async () => {
    const { provider_tokens: tokens } = (await readOwnStructure()).tables;

    assert.deepEqual(readIndexes(tokens), [
      ['PRIMARY', 'id'],
      ['uq_provider_tokens_identity_client', 'identity_id, client_id'],
    ]);
    assert.deepEqual({ ...tokens.foreignKeys }, {
      fk_provider_tokens_identity: {
        columns: 'identity_id', references: 'user_identities.id', onUpdate: 'RESTRICT', onDelete: 'CASCADE',
      },
    });
    assert.deepEqual(await down({ names: [PROVIDER_TOKENS_MIGRATION.name] }), { files: [`${PROVIDER_TOKENS_MIGRATION.id}.down.sql`], isDryRun: false });
    assert.deepEqual(await listTableNames(testDb), ['_migrations', ...REPOSITORY_TABLES.filter((table) => table !== TABLE.PROVIDER_TOKENS)].toSorted());
    assert.deepEqual(await verify(), {
      database: testDb.name,
      tableCount: REPOSITORY_TABLES.length - 1,
      differences: [],
      notes: [`not applied, and so not compared: ${PROVIDER_TOKENS_MIGRATION.id}`],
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
