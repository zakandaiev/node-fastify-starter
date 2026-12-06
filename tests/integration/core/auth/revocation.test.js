import { settleAlerts } from '#core/alert/index.js';
import { signInWithProvider } from '#core/auth/account.js';
import { enqueueGrantRevocations, runRevocationTask } from '#core/auth/revocation.js';
import { findUpstreamError } from '#core/http/index.js';
import { OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { createTaskDrain } from '#core/task/drain.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { SCOPE } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { removeOwnAccount, removeUser } from '#modules/users/users.service.js';
import {
  accept,
  createAlertReceiver,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb, SMALL_POOL } from '#root/tests/helper/db.js';
import { typeErrorOf } from '#root/tests/helper/error.js';
import { findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  APPLE_SERVICES_ID,
  createAppleMockProvider,
  REFUSAL_DESCRIPTION,
  withProvider,
} from '#root/tests/helper/oauth.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  connectAppRedis,
  createActor,
  openLoggedApp,
  profileOf,
  runInApp,
  runInTransaction,
  signInByProvider,
  TEST_CLIENT,
  TEST_REQUEST,
} from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { isUuid, uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import { randomToken } from '#utils/random.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const PROVIDER_ID = 'apple';
const TYPE = TASK_TYPE.PROVIDER_TOKEN_REVOKE;

// The other client a grant of Apple goes to: an app of the team, by its bundle id.
const BUNDLE_ID = 'com.example.app';

// Google of the repository names no revocationUrl, and GitHub is no provider of the config.
const PLAIN_PROVIDER_ID = 'google';
const UNKNOWN_PROVIDER_ID = 'github';

// The record of Apple on the mock with its key and without the client id of the site, and with neither, as env leaves
// it off.
const SITE_OFF = Object.freeze({ clientId: null });
const KEYLESS = Object.freeze({
  clientId: null,
  teamId: null,
  keyId: null,
  privateKey: null,
});

const SIGNATURE = 'enqueueGrantRevocations(userId)';
const USER_ID_REFUSAL = `${SIGNATURE} requires the UUID of a user`;
const OUTSIDE_MESSAGE = `${SIGNATURE} runs inside withTransaction(), with the deletion of the user`;

const REFUSED_TITLE = 'Grant revocation refused';
const REFUSED_MESSAGE = 'The app could not revoke the grant of a deleted user at its provider, which refused the client or has no setting for it here: the task is tried again by its backoff, and its token is gone once the last attempt fails';
const OFF_MESSAGE = 'The grant of a deleted user waits for its provider: the record has no revocationUrl or no secret of its client';
const GONE_MESSAGE = 'The grant of a deleted user is gone from its provider already';
const OFF_REASON = 'provider-off';
const REFUSED_FIELDS = Object.freeze(['message', 'table', 'id', 'type', 'attempts', 'providerId', 'reason']);

const OAUTH_ERROR = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  INVALID_GRANT: 'invalid_grant',
  INVALID_CLIENT: 'invalid_client',
  UNAUTHORIZED_CLIENT: 'unauthorized_client',
  TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable',
});

const SUCCESS = Object.freeze({ status: OUTBOX_OUTCOME.SUCCESS });
const GONE = Object.freeze({ status: OUTBOX_OUTCOME.CANCELLED, reason: 'gone' });

const NOTHING_DRAINED = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});

const TOKENS_SQL = `
  SELECT t.id, t.client_id, t.refresh_token
  FROM provider_tokens t
  JOIN user_identities i ON i.id = t.identity_id
  WHERE i.provider = :provider AND i.provider_user_id = :subject
  ORDER BY t.id
`;
const TASKS_SQL = 'SELECT type, user_id, payload, dedup_key, status, attempts, claim_token, last_error FROM tasks ORDER BY dedup_key';

// A minute in the past: the clock of the database steps back now and then, and a task due "now" may not be due for the
// claim.
const MAKE_DUE_SQL = 'UPDATE tasks SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 MINUTE';
const LEFT_SQL = `
  SELECT
    (SELECT COUNT(*) FROM users WHERE id IN (:userIds)) AS users,
    (SELECT COUNT(*) FROM user_identities WHERE user_id IN (:userIds)) AS identities,
    (SELECT COUNT(*) FROM provider_tokens WHERE id IN (:tokenIds)) AS tokens
`;

// The providers of the repository, with the record of Apple on the mock in place of the one of the config.
const { providers: REPOSITORY_PROVIDERS } = createTestConfig().oauth;

// A drain claims every task that is due: each test reads its own alone.
if (!testDb.skip) {
  before(() => up());
  beforeEach(() => testDb.readRows(`DELETE FROM ${TABLE.TASKS}`));
}

// Redis keys of its own for each app: the dedupe of an alert of one test holds nothing back in the next.
async function openApp(t, { receiver, fields } = {}) {
  const mock = await createAppleMockProvider(t, fields);
  const { fastify, sink } = await openLoggedApp(t, testDb, {
    receiver,
    db: SMALL_POOL,
    redis: { keyPrefix: `${testRedis.keyPrefix}${uuidv7()}:` },
    oauth: { providers: withProvider(REPOSITORY_PROVIDERS, mock.record) },
  });

  await connectAppRedis(fastify);

  return { fastify, sink, mock };
}

function grantOf(clientId, refreshToken = randomToken()) {
  return { clientId, refreshToken };
}

function signInWithGrant(fastify, profile, grant) {
  return runInApp(fastify, () => signInWithProvider({
    providerId: PROVIDER_ID,
    profile,
    grant,
    client: TEST_CLIENT,
    request: TEST_REQUEST,
  }));
}

function readTokens(subject) {
  return testDb.readRows(TOKENS_SQL, { provider: PROVIDER_ID, subject });
}

function readTasks() {
  return testDb.readRows(TASKS_SQL);
}

// In the order of TASKS_SQL: by the key, as the binary collation of its column compares it.
function sortByKey(tasks) {
  return tasks.toSorted((first, second) => (first.dedup_key < second.dedup_key ? -1 : 1));
}

// The task the deletion sets for a row of provider_tokens, waiting for its first attempt.
function revocationTaskOf(token) {
  return {
    type: TYPE,
    user_id: null,
    payload: { providerId: PROVIDER_ID, clientId: token.client_id, secret: token.refresh_token },
    dedup_key: `revoke:${token.id}`,
    status: OUTBOX_STATUS.PENDING,
    attempts: 0,
    claim_token: null,
    last_error: null,
  };
}

function payloadOf(clientId, secret, providerId = PROVIDER_ID) {
  return { providerId, clientId, secret };
}

// The task as a worker hands it over at its first attempt.
function claimedRowOf(payload) {
  return {
    id: uuidv7(),
    type: TYPE,
    userId: null,
    payload,
    attempts: 1,
    claimToken: uuidv7(),
  };
}

function revoke(fastify, row) {
  return runInApp(fastify, () => runRevocationTask(row.payload, row));
}

function refusalOf(error, status = HTTP_STATUS.BAD_REQUEST) {
  return { status, body: { error, error_description: REFUSAL_DESCRIPTION } };
}

// The rejection as revokeGrant() gives it: UPSTREAM_ERROR, for the status of the answer and its OAuth error.
function describeRefusal(error) {
  const upstreamError = findUpstreamError(error);

  return [error.code, upstreamError?.reason, upstreamError?.status, upstreamError?.providerError];
}

function refusedBlockOf(row, { providerId = PROVIDER_ID, reason }) {
  return {
    message: REFUSED_MESSAGE,
    table: TABLE.TASKS,
    id: row.id,
    type: TYPE,
    attempts: row.attempts,
    providerId,
    reason,
  };
}

function readRefusedBlocks(receiver) {
  return receiver.requests
    .filter((request) => request.body.title === REFUSED_TITLE)
    .map((request) => pick(readBlock(request.body, 'Error'), REFUSED_FIELDS));
}

// The token is the secret of the task, and the words of a refusal are the provider's: neither goes to a line of the log
// or to an alert.
function assertUntold(token, { sink, receiver }) {
  const told = JSON.stringify([sink.lines, receiver?.requests ?? []]);

  assert.equal(told.includes(token), false, 'The token reached the log or an alert');
  assert.equal(told.includes(REFUSAL_DESCRIPTION), false, 'The words of a refusal reached the log or an alert');
}

describe('enqueueGrantRevocations', { skip: testRedis.skip || testDb.skip }, () => {
  test('refuses a user that is no UUID with a TypeError, and a call outside the transaction of the deletion with an error, and sets no task', async (t) => {
    const { fastify } = await openApp(t);
    const { userId } = await signInWithGrant(fastify, profileOf(), grantOf(APPLE_SERVICES_ID));

    await mapSeries([undefined, 'user-1', userId.toUpperCase()], (wrong) => assert.rejects(
      runInTransaction(fastify, () => enqueueGrantRevocations(wrong)),
      typeErrorOf(USER_ID_REFUSAL),
    ));
    await assert.rejects(runInApp(fastify, () => enqueueGrantRevocations(userId)), { name: 'Error', message: OUTSIDE_MESSAGE });

    assert.deepEqual(await readTasks(), []);
  });

  test('sets a task of provider.token_revoke for each token of the user, two for the two clients of one identity: of no user, the provider, the client and the token as the secret of its payload, revoke:<id of the token> for its key; again for the same tokens it sets none, and a user without a token gets none while the token of another user stays out', async (t) => {
    const { fastify } = await openApp(t);
    const [profile, otherProfile] = [profileOf(), profileOf()];
    const { userId } = await signInWithGrant(fastify, profile, grantOf(APPLE_SERVICES_ID));

    await signInWithGrant(fastify, profile, grantOf(BUNDLE_ID));
    await signInWithGrant(fastify, otherProfile, grantOf(APPLE_SERVICES_ID));

    const { userId: bareId } = await signInByProvider(fastify, PROVIDER_ID, profileOf());
    const tokens = await readTokens(profile.subject);
    const ids = await runInTransaction(fastify, () => enqueueGrantRevocations(userId));
    const again = await runInTransaction(fastify, () => enqueueGrantRevocations(userId));
    const bare = await runInTransaction(fastify, () => enqueueGrantRevocations(bareId));

    assert.deepEqual(tokens.map((token) => token.client_id).toSorted(), [APPLE_SERVICES_ID, BUNDLE_ID].toSorted());
    assert.deepEqual(ids.map((id) => isUuid(id)), [true, true]);
    assert.deepEqual([again, bare], [[null, null], []]);
    assert.deepEqual(await readTasks(), sortByKey(tokens.map((token) => revocationTaskOf(token))));
  });

  test('leaves the tasks of the tokens of a user deleted through removeOwnAccount and through removeUser, pending, once the user, the identities and the tokens are gone', async (t) => {
    const { fastify } = await openApp(t);
    const managerId = await createActor(testDb, [SCOPE.USERS_MANAGE]);
    const profiles = [profileOf(), profileOf()];
    const userIds = await mapSeries(profiles, async (profile) => (await signInWithGrant(fastify, profile, grantOf(APPLE_SERVICES_ID))).userId);
    const [ownId, removedId] = userIds;

    await signInWithGrant(fastify, profiles[1], grantOf(BUNDLE_ID));

    const tokens = (await mapSeries(profiles, (profile) => readTokens(profile.subject))).flat();
    const removed = [
      await runInApp(fastify, () => removeOwnAccount({ userId: ownId, request: TEST_REQUEST })),
      await runInApp(fastify, () => removeUser({ id: removedId, actorId: managerId, request: TEST_REQUEST })),
    ];
    const [left] = await testDb.readRows(LEFT_SQL, { userIds, tokenIds: tokens.map((token) => token.id) });

    assert.deepEqual(removed, [true, true]);
    assert.equal(tokens.length, 3);
    assert.deepEqual(left, { users: 0, identities: 0, tokens: 0 });
    assert.deepEqual(await readTasks(), sortByKey(tokens.map((token) => revocationTaskOf(token))));
  });
});

describe('runRevocationTask', { skip: testRedis.skip || testDb.skip }, () => {
  test('revokes the token at the revocationUrl of the record as the client it was issued to, the site or an app, with refresh_token for its hint, and resolves with a success; the token reaches no line of the log', async (t) => {
    const { fastify, sink, mock } = await openApp(t);
    const grants = [APPLE_SERVICES_ID, BUNDLE_ID].map((clientId) => grantOf(clientId, mock.issueRefreshToken(clientId)));
    const outcomes = await mapSeries(grants, (grant) => revoke(fastify, claimedRowOf(payloadOf(grant.clientId, grant.refreshToken))));

    assert.deepEqual(outcomes, [SUCCESS, SUCCESS]);
    assert.deepEqual(mock.revoked, grants.map((grant) => ({ token: grant.refreshToken, clientId: grant.clientId })));
    assert.deepEqual(mock.requests.map((request) => [request.path, pick(request.form, ['token', 'token_type_hint', 'client_id'])]), grants.map((grant) => ['/revoke', {
      token: grant.refreshToken,
      token_type_hint: 'refresh_token',
      client_id: grant.clientId,
    }]));
    grants.forEach((grant) => assertUntold(grant.refreshToken, { sink }));
  });

  test('revokes with the key of the record alone: the token of an app goes back while the sign-in on the web, which needs the client id of the site, is off', async (t) => {
    const { fastify, mock } = await openApp(t, { fields: SITE_OFF });
    const token = mock.issueRefreshToken(BUNDLE_ID);

    assert.deepEqual(await revoke(fastify, claimedRowOf(payloadOf(BUNDLE_ID, token))), SUCCESS);
    assert.deepEqual(mock.revoked, [{ token, clientId: BUNDLE_ID }]);
  });

  test('resolves with a cancel for the reason gone, a warning and no alert when the provider answers invalid_request: the user has stopped using the app with their account, and nothing is left to revoke', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, sink, mock } = await openApp(t, { receiver });
    const token = mock.issueRefreshToken();

    mock.setRevokeAnswer(refusalOf(OAUTH_ERROR.INVALID_REQUEST));

    const outcome = await revoke(fastify, claimedRowOf(payloadOf(APPLE_SERVICES_ID, token)));

    await settleAlerts(fastify.redis);

    assert.deepEqual(outcome, GONE);
    assert.deepEqual(findLogLines(sink, GONE_MESSAGE).map((line) => [line.level, line.providerId, line.err.code, line.err.cause.providerError]), [
      [LOG_LEVEL.WARN, PROVIDER_ID, ERROR_CODE.UPSTREAM_ERROR, OAUTH_ERROR.INVALID_REQUEST],
    ]);
    assert.deepEqual(readTitles(receiver), []);
    assertUntold(token, { sink, receiver });
  });

  test('throws and tells at once, by the alert Grant revocation refused of the first attempt, a refusal no later attempt gets past without a person: invalid_grant for a token of another client, invalid_client and unauthorized_client; one alert for each reason, the same refusal again held back', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, sink, mock } = await openApp(t, { receiver });
    const token = mock.issueRefreshToken();

    // The mock refuses the token of the site revoked as the app with invalid_grant of its own; null leaves its answer be.
    const refusals = [
      [claimedRowOf(payloadOf(BUNDLE_ID, token)), null],
      [claimedRowOf(payloadOf(BUNDLE_ID, token)), null],
      [claimedRowOf(payloadOf(APPLE_SERVICES_ID, token)), refusalOf(OAUTH_ERROR.INVALID_CLIENT)],
      [claimedRowOf(payloadOf(APPLE_SERVICES_ID, token)), refusalOf(OAUTH_ERROR.UNAUTHORIZED_CLIENT)],
    ];
    const [otherClient, , invalidClient, unauthorizedClient] = refusals.map(([row]) => row);
    const errors = await mapSeries(refusals, ([row, answer]) => {
      mock.setRevokeAnswer(answer);

      return rejectionOf(revoke(fastify, row));
    });

    await settleAlerts(fastify.redis);

    assert.deepEqual(errors.map((error) => describeRefusal(error)), [
      OAUTH_ERROR.INVALID_GRANT,
      OAUTH_ERROR.INVALID_GRANT,
      OAUTH_ERROR.INVALID_CLIENT,
      OAUTH_ERROR.UNAUTHORIZED_CLIENT,
    ].map((providerError) => [ERROR_CODE.UPSTREAM_ERROR, UPSTREAM_FAILURE.STATUS, HTTP_STATUS.BAD_REQUEST, providerError]));
    assert.deepEqual(readTitles(receiver), [REFUSED_TITLE, REFUSED_TITLE, REFUSED_TITLE]);
    assert.deepEqual(readRefusedBlocks(receiver), [
      refusedBlockOf(otherClient, { reason: OAUTH_ERROR.INVALID_GRANT }),
      refusedBlockOf(invalidClient, { reason: OAUTH_ERROR.INVALID_CLIENT }),
      refusedBlockOf(unauthorizedClient, { reason: OAUTH_ERROR.UNAUTHORIZED_CLIENT }),
    ]);
    assertUntold(token, { sink, receiver });
  });

  test('throws for the backoff with no alert of its own when the provider fails otherwise: a status without an OAuth error, and an OAuth error that is no refusal of the app', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, sink, mock } = await openApp(t, { receiver });
    const token = mock.issueRefreshToken();
    const errors = await mapSeries([
      { status: HTTP_STATUS.SERVICE_UNAVAILABLE, body: '' },
      refusalOf(OAUTH_ERROR.TEMPORARILY_UNAVAILABLE),
    ], (answer) => {
      mock.setRevokeAnswer(answer);

      return rejectionOf(revoke(fastify, claimedRowOf(payloadOf(APPLE_SERVICES_ID, token))));
    });

    await settleAlerts(fastify.redis);

    assert.deepEqual(errors.map((error) => describeRefusal(error)), [
      [ERROR_CODE.UPSTREAM_ERROR, UPSTREAM_FAILURE.STATUS, HTTP_STATUS.SERVICE_UNAVAILABLE, undefined],
      [ERROR_CODE.UPSTREAM_ERROR, UPSTREAM_FAILURE.STATUS, HTTP_STATUS.BAD_REQUEST, OAUTH_ERROR.TEMPORARILY_UNAVAILABLE],
    ]);
    assert.deepEqual(readTitles(receiver), []);
    assertUntold(token, { sink, receiver });
  });

  test('throws with the alert Grant revocation refused and calls nobody for a provider that cannot revoke here: a record without its key, one without a revocationUrl, and an id the config does not know', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, sink, mock } = await openApp(t, { receiver, fields: KEYLESS });
    const token = randomToken();
    const rows = [PROVIDER_ID, PLAIN_PROVIDER_ID, UNKNOWN_PROVIDER_ID].map((providerId) => claimedRowOf(payloadOf(APPLE_SERVICES_ID, token, providerId)));
    const errors = await mapSeries(rows, (row) => rejectionOf(revoke(fastify, row)));

    await settleAlerts(fastify.redis);

    assert.deepEqual(errors.map((error) => [error.constructor, error.message]), rows.map(() => [Error, OFF_MESSAGE]));
    assert.deepEqual(mock.requests, []);
    assert.deepEqual(readRefusedBlocks(receiver), rows.map((row) => refusedBlockOf(row, { providerId: row.payload.providerId, reason: OFF_REASON })));
    assertUntold(token, { sink, receiver });
  });
});

describe('createTaskDrain: the revocation of a deleted user', { skip: testRedis.skip || testDb.skip }, () => {
  test('a worker drains the task the deletion has set: the token goes back to the provider with the client it was issued to, and the task ends done with its secret gone from the payload', async (t) => {
    const { fastify, sink, mock } = await openApp(t);
    const profile = profileOf();
    const token = mock.issueRefreshToken();
    const { userId } = await signInWithGrant(fastify, profile, grantOf(APPLE_SERVICES_ID, token));
    const [kept] = await readTokens(profile.subject);

    await runInApp(fastify, () => removeOwnAccount({ userId, request: TEST_REQUEST }));

    const waiting = await readTasks();

    await testDb.readRows(MAKE_DUE_SQL);

    const drained = await runInApp(fastify, () => createTaskDrain().drain());
    const [done, ...others] = await readTasks();

    assert.deepEqual(waiting, [revocationTaskOf(kept)]);
    assert.deepEqual(drained, { ...NOTHING_DRAINED, processedCount: 1 });
    assert.deepEqual(others, []);
    assert.deepEqual(done, {
      ...revocationTaskOf(kept),
      payload: { providerId: PROVIDER_ID, clientId: APPLE_SERVICES_ID },
      status: OUTBOX_STATUS.DONE,
      attempts: 1,
    });
    assert.deepEqual(mock.revoked, [{ token, clientId: APPLE_SERVICES_ID }]);
    assertUntold(token, { sink });
  });
});
