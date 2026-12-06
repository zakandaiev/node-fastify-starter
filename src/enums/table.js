export const TABLE = Object.freeze({
  USERS: 'users',
  USER_IDENTITIES: 'user_identities',
  GROUPS: 'groups',
  GROUP_SCOPES: 'group_scopes',
  USER_GROUPS: 'user_groups',
  AUDIT_LOGS: 'audit_logs',
  SESSIONS: 'sessions',
  NOTIFICATIONS: 'notifications',
  TASKS: 'tasks',
  JOB_RUNS: 'job_runs',
  VERIFICATION_CODES: 'verification_codes',
  SIGN_IN_CODES: 'sign_in_codes',
  API_KEYS: 'api_keys',
  API_KEY_SCOPES: 'api_key_scopes',
  PUSH_SUBSCRIPTIONS: 'push_subscriptions',
  PROVIDER_TOKENS: 'provider_tokens',
});

// The tables whose rows a delete in a table reaches through a foreign key (ON DELETE CASCADE or SET NULL): the server
// changes them with no statement of theirs. A test compares it with the foreign keys of the migrations.
export const TABLE_DEPENDENTS = Object.freeze({
  [TABLE.USERS]: Object.freeze([
    TABLE.USER_IDENTITIES,
    TABLE.USER_GROUPS,
    TABLE.SESSIONS,
    TABLE.NOTIFICATIONS,
    TABLE.TASKS,
    TABLE.VERIFICATION_CODES,
    TABLE.SIGN_IN_CODES,
    TABLE.API_KEYS,
    TABLE.PUSH_SUBSCRIPTIONS,
  ]),
  [TABLE.GROUPS]: Object.freeze([TABLE.GROUP_SCOPES, TABLE.USER_GROUPS]),
  [TABLE.API_KEYS]: Object.freeze([TABLE.API_KEY_SCOPES]),
  [TABLE.SESSIONS]: Object.freeze([TABLE.PUSH_SUBSCRIPTIONS]),
  [TABLE.USER_IDENTITIES]: Object.freeze([TABLE.PROVIDER_TOKENS]),
});

// The columns that hold a key of the upload storage: a file none of them names is an orphan of the storage cleanup. A
// test compares it with the columns of the migrations.
export const STORAGE_KEY_COLUMNS = Object.freeze({
  [TABLE.USERS]: Object.freeze(['avatar_key']),
});
