import { assertActorHolds } from '#core/authz/scope.js';
import { createContext, runInContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createLogger } from '#core/logger/index.js';
import { SCOPE, SCOPE_ALL } from '#enums/scope.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createKeyDb } from '#root/tests/helper/api-key.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const FORBIDDEN = Object.freeze({ name: 'AppError', code: 'AUTHORIZATION_ERROR' });
const CEILING_MESSAGE = 'assertActorHolds(actor, { requirement, scopes, ceiling }) requires the ceiling as a list of strings, the scopes of the API key of the request, or null for none';

const MANAGE_GROUPS = Object.freeze([SCOPE.GROUPS_MANAGE]);

// An active actor whose groups grant these scopes, "*" for full access, on a database of the test.
function openActor(granted) {
  const config = createTestConfig();
  const stub = createKeyDb();
  const context = createContext({ config, log: createLogger(config.logger), db: stub.db });
  const actor = { id: uuidv7(), status: USER_STATUS.ACTIVE };

  stub.grant(actor.id, granted);

  return {
    stub,
    holds: (call) => runInContext(context, () => withTransaction(() => assertActorHolds(actor, call))),
    holdsOutside: (call) => runInContext(context, () => assertActorHolds(actor, call)),
  };
}

describe('assertActorHolds with a ceiling', () => {
  test('caps what the actor holds to the codes of the ceiling: a key of groups:manage of a holder of full access gives a group no more than groups:manage', async () => {
    const { holds } = openActor([SCOPE_ALL]);

    assert.equal(await holds({ requirement: MANAGE_GROUPS, scopes: [SCOPE.GROUPS_MANAGE], ceiling: MANAGE_GROUPS }), true);
    assert.equal(await holds({ requirement: MANAGE_GROUPS, scopes: [], ceiling: MANAGE_GROUPS }), true);
    await Promise.all([[SCOPE.USERS_MANAGE], [SCOPE.GROUPS_ALL], [SCOPE_ALL], [SCOPE.GROUPS_READ]].map(async (scopes) => {
      await assert.rejects(holds({ requirement: MANAGE_GROUPS, scopes, ceiling: MANAGE_GROUPS }), FORBIDDEN, inspect(scopes));
    }));
  });

  test('meets the requirement within the ceiling alone, and grants nothing of the ceiling the groups of the actor do not grant', async () => {
    const { holds } = openActor([SCOPE.GROUPS_READ]);
    const ceiling = [SCOPE.GROUPS_READ, SCOPE.GROUPS_MANAGE];

    await assert.rejects(holds({ requirement: MANAGE_GROUPS, scopes: [], ceiling }), FORBIDDEN);
    await assert.rejects(openActor([SCOPE_ALL]).holds({ requirement: [SCOPE.USERS_MANAGE], scopes: [], ceiling: MANAGE_GROUPS }), FORBIDDEN);
    assert.equal(await holds({ requirement: [SCOPE.GROUPS_READ], scopes: [SCOPE.GROUPS_READ], ceiling }), true);
  });

  test('judges by the groups of the actor alone without a ceiling, null or left out', async () => {
    const { holds } = openActor([SCOPE_ALL]);

    assert.equal(await holds({ requirement: MANAGE_GROUPS, scopes: [SCOPE_ALL], ceiling: null }), true);
    assert.equal(await holds({ requirement: MANAGE_GROUPS, scopes: [SCOPE.USERS_MANAGE] }), true);
  });

  test('refuses a ceiling that is no list of strings with a TypeError, before any statement and before it looks for a transaction', async () => {
    const { stub, holdsOutside } = openActor([SCOPE_ALL]);

    await Promise.all([SCOPE.GROUPS_MANAGE, [42], {}, [SCOPE.GROUPS_MANAGE, null]].map(async (ceiling) => {
      await assert.rejects(holdsOutside({ requirement: MANAGE_GROUPS, scopes: [], ceiling }), { name: 'TypeError', message: CEILING_MESSAGE }, inspect(ceiling));
    }));
    assert.deepEqual(stub.questions, []);
  });
});
