import { createApiKeyConfig } from '#config/api-key.js';
import { HEADER } from '#enums/header.js';
import { createStubDb, toStubResult } from '#root/tests/helper/db.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { ALPHABET, randomString } from '#utils/random.js';

export const KEY_PREFIX = createApiKeyConfig().prefix;
export const KEY_SECRET_LENGTH = 43;
export const KEY_REGEXP = new RegExp(`^${KEY_PREFIX}[A-Za-z0-9]{${KEY_SECRET_LENGTH}}$`);

const EVERY_KIND = 'every';

const KEY_NAME = 'Stub key';

export function createKeyText(prefix = KEY_PREFIX) {
  return `${prefix}${randomString(KEY_SECRET_LENGTH, ALPHABET.ALPHANUMERIC)}`;
}

export function toKeyBearer(key) {
  return { [HEADER.AUTHORIZATION]: `Bearer ${key}` };
}

function toKeyRows({
  id,
  userId,
  scopes,
  isTouchDue,
}) {
  return scopes.map((scope) => ({
    id,
    user_id: userId,
    scope,
    is_touch_due: isTouchDue
      ? 1
      : 0,
  }));
}

function toGrantRows(scopes) {
  return scopes.map((scope) => (scope === '*'
    ? { is_superadmin: true, scope: null }
    : { is_superadmin: false, scope }));
}

function answerKey(store, { keyHash }) {
  return toStubResult(store.keys.has(keyHash)
    ? toKeyRows(store.keys.get(keyHash))
    : []);
}

function answerGrants(store, { userId }) {
  return toStubResult(toGrantRows(store.grants.get(userId) ?? []));
}

function answerTouch(store) {
  if (store.state.touchFailure !== null) {
    throw store.state.touchFailure;
  }

  return toStubResult([], 1);
}

function answerRevoke(store, { id, userId }) {
  const gone = [...store.keys].filter(([, key]) => key.userId === userId && (id === undefined || key.id === id));

  gone.forEach(([keyHash]) => store.keys.delete(keyHash));

  return toStubResult(gone.map(([keyHash, key]) => ({ id: key.id, key_hash: keyHash, name: KEY_NAME })));
}

function answerNothing() {
  return toStubResult([]);
}

const STATEMENTS = Object.freeze([
  { mark: 'FROM api_keys k', kind: 'key', answer: answerKey },
  { mark: 'FROM user_groups ug', kind: 'grants', answer: answerGrants },
  { mark: 'UPDATE api_keys', kind: 'touch', answer: answerTouch },
  { mark: 'DELETE FROM api_keys', kind: 'revoke', answer: answerRevoke },
]);

function findStatement(sql) {
  return STATEMENTS.find(({ mark }) => sql.includes(mark)) ?? { kind: sql, answer: answerNothing };
}

async function query(store, sql, binding, options) {
  const { kind, answer } = findStatement(sql);

  store.questions.push({ kind, ...binding, ...options });
  await Promise.all([store.holds.get(EVERY_KIND), store.holds.get(kind)]);

  if (store.state.failure !== null) {
    throw store.state.failure;
  }

  return answer(store, binding);
}

function hold(store, kind = EVERY_KIND) {
  const held = Promise.withResolvers();

  store.holds.set(kind, held.promise);

  function release() {
    store.holds.delete(kind);
    held.resolve();

    return true;
  }

  return release;
}

function addKey(store, key, {
  id = uuidv7(),
  userId = uuidv7(),
  scopes,
  granted = scopes,
  isTouchDue = false,
}) {
  store.keys.set(sha256(key), {
    id,
    userId,
    scopes,
    isTouchDue,
  });
  store.grants.set(userId, granted);

  return { id, userId };
}

function removeKey(store, key) {
  return store.keys.delete(sha256(key));
}

function grant(store, userId, scopes) {
  store.grants.set(userId, scopes);

  return true;
}

function listKinds(store) {
  return store.questions.map((question) => question.kind);
}

export function createKeyDb() {
  const store = {
    keys: new Map(),
    grants: new Map(),
    holds: new Map(),
    questions: [],
    state: { failure: null, touchFailure: null },
  };

  return {
    db: createStubDb(query.bind(null, store)),
    state: store.state,
    questions: store.questions,
    hold: hold.bind(null, store),
    addKey: addKey.bind(null, store),
    removeKey: removeKey.bind(null, store),
    grant: grant.bind(null, store),
    listKinds: listKinds.bind(null, store),
  };
}
