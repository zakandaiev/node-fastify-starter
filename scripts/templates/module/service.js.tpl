import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockAccount } from '#core/auth/user.js';
import { buildPatch } from '#core/db/patch.js';
import { withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import {
  delete{{Singular}},
  find{{Singular}},
  find{{Plural}},
  insert{{Singular}},
  lockOwn{{Singular}},
  update{{Singular}}Fields,
} from '#modules/{{module}}/{{module}}.repository.js';
import { assertUuid, uuidv7 } from '#utils/id.js';
import { diff, pick } from '#utils/object.js';
import { isObject } from '#utils/type.js';

const FIELDS = Object.freeze(['title']);

function notFound() {
  return new AppError(ERROR_CODE.NOT_FOUND_ERROR);
}

function assertOwnCall({ userId, id }, signature) {
  assertUuid(userId, signature, 'a user');
  assertUuid(id, signature, 'the {{noun}}');

  return true;
}

// The user first, as in every flow that writes what belongs to a user: one deleted meanwhile is signed out and a blocked
// one refused, where an insert would fail on the foreign key with a 500.
function writeAsOwner(userId, write) {
  return withTransaction(async () => {
    await lockAccount(userId);

    return write();
  }, SESSION_TRANSACTION);
}

export async function list{{Plural}}({ userId, payload } = {}) {
  assertUuid(userId, 'list{{Plural}}({ userId, payload })', 'a user');

  return find{{Plural}}(userId, payload);
}

export async function read{{Singular}}({ userId, id } = {}) {
  assertOwnCall({ userId, id }, 'read{{Singular}}({ userId, id })');

  const row = await find{{Singular}}(userId, id);

  if (row === null) {
    throw notFound();
  }

  return row;
}

export async function create{{Singular}}({ userId, input } = {}) {
  const signature = 'create{{Singular}}({ userId, input })';

  assertUuid(userId, signature, 'a user');

  if (!isObject(input)) {
    throw new TypeError(`${signature} requires the fields of the {{noun}}`);
  }

  return writeAsOwner(userId, () => insert{{Singular}}({ id: uuidv7(), userId, ...pick(input, FIELDS) }));
}

async function change{{Singular}}({ userId, id }, patch) {
  const before = await lockOwn{{Singular}}(userId, id);

  if (before === null) {
    throw notFound();
  }

  const changed = Object.keys(diff(pick(before, FIELDS), pick({ ...before, ...patch }, FIELDS)));

  return changed.length
    ? update{{Singular}}Fields(userId, id, pick(patch, changed))
    : before;
}

export async function update{{Singular}}({ userId, id, input } = {}) {
  assertOwnCall({ userId, id }, 'update{{Singular}}({ userId, id, input })');

  const patch = buildPatch(input, { allowed: FIELDS });

  return writeAsOwner(userId, () => change{{Singular}}({ userId, id }, patch));
}

export async function remove{{Singular}}({ userId, id } = {}) {
  assertOwnCall({ userId, id }, 'remove{{Singular}}({ userId, id })');

  if (!(await writeAsOwner(userId, () => delete{{Singular}}(userId, id)))) {
    throw notFound();
  }

  return true;
}
