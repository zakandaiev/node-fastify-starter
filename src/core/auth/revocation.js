import { alert } from '#core/alert/index.js';
import { findProvider, hasClientSecret, revokeGrant } from '#core/auth/oauth/provider.js';
import { getContext } from '#core/context/index.js';
import { createQuery } from '#core/db/query.js';
import { isInTransaction } from '#core/db/transaction.js';
import { findUpstreamError } from '#core/http/index.js';
import { OUTBOX_OUTCOME } from '#core/outbox/drain.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { enqueueTask } from '#core/task/index.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { mapSeries } from '#utils/async.js';
import { assertUuid } from '#utils/id.js';

const SIGNATURE = 'enqueueGrantRevocations(userId)';
const REVOKE_KEY_PREFIX = 'revoke:';

const GRANTS_SQL = `
  SELECT t.id, i.provider, t.client_id, t.refresh_token
  FROM user_identities i
  JOIN provider_tokens t ON t.identity_id = i.id
  WHERE i.user_id = :userId
`;

const GONE_MESSAGE = 'The grant of a deleted user is gone from its provider already';
const OFF_MESSAGE = 'The grant of a deleted user waits for its provider: the record has no revocationUrl or no secret of its client';

// Why a revocation is cancelled: the task keeps it as its last error.
const GONE_REASON = 'gone';

// Apple answers 200 for a token that is no longer valid, and invalid_request once the user has stopped using the app with
// their account: nothing is left to revoke. invalid_grant names another client than the token's, a fault of the row.
const GONE_ERROR = 'invalid_request';
const OFF_REASON = 'provider-off';

// What no later attempt gets past without a person: a client the provider refuses, a token of another client.
const APP_ERRORS = Object.freeze(['invalid_client', 'invalid_grant', 'unauthorized_client']);

// A refusal of the app is told at each attempt, not after the last: every grant waits for the settings, and the outbox
// erases the token of a task that fails.
const REFUSED_ALERT = Object.freeze({
  title: 'Grant revocation refused',
  key: 'revocation-refused',
  message: 'The app could not revoke the grant of a deleted user at its provider, which refused the client or has no setting for it here: the task is tried again by its backoff, and its token is gone once the last attempt fails',
});
const KEY_SEPARATOR = ':';

// Inside the transaction of the deletion, after the lock of the user and before the row goes: its identities and their
// tokens go with it, and the task of each token belongs to nobody, so that it outlives them. The token is the secret of
// the task, which the outbox erases once the task ends.
export async function enqueueGrantRevocations(userId) {
  assertUuid(userId, SIGNATURE, 'a user');

  if (!isInTransaction()) {
    throw new Error(`${SIGNATURE} runs inside withTransaction(), with the deletion of the user`);
  }

  const rows = (await createQuery(GRANTS_SQL, { userId }).execute()).fetchAll();

  return mapSeries(rows, (row) => enqueueTask({
    type: TASK_TYPE.PROVIDER_TOKEN_REVOKE,
    payload: { providerId: row.provider, clientId: row.clientId, secret: row.refreshToken },
    dedupKey: `${REVOKE_KEY_PREFIX}${row.id}`,
  }));
}

function readProviderError(upstreamError) {
  return upstreamError?.reason === UPSTREAM_FAILURE.STATUS
    ? upstreamError.providerError
    : undefined;
}

function alertRefused(row, { providerId, reason }, error) {
  return alert({
    title: REFUSED_ALERT.title,
    dedupeKey: [REFUSED_ALERT.key, providerId, reason].join(KEY_SEPARATOR),
    throttleClass: THROTTLE_CLASS.FAILURE,
    error: {
      message: REFUSED_ALERT.message,
      table: OUTBOX_QUEUE.TASKS.table,
      id: row.id,
      type: row.type,
      attempts: row.attempts,
      providerId,
      reason,
      cause: error,
    },
  });
}

// The task a deletion sets, payload { providerId, clientId, secret }. A provider without its revocationUrl or the secret
// of its client fails the attempt, as any other failure does: the grant is still there, so the task is tried again. The
// key alone serves an app, whatever the sign-in on the web.
export async function runRevocationTask(payload, row) {
  const { log, config } = getContext();
  const { providerId } = payload;
  const provider = findProvider(config.oauth, providerId);

  if (provider?.revocationUrl === undefined || !hasClientSecret(provider)) {
    const error = new Error(OFF_MESSAGE);

    await alertRefused(row, { providerId, reason: OFF_REASON }, error);

    throw error;
  }

  try {
    await revokeGrant(provider, { clientId: payload.clientId, token: payload.secret });

    return { status: OUTBOX_OUTCOME.SUCCESS };
  } catch (error) {
    const providerError = readProviderError(findUpstreamError(error));

    if (providerError === GONE_ERROR) {
      log.warn({ err: error, providerId }, GONE_MESSAGE);

      return { status: OUTBOX_OUTCOME.CANCELLED, reason: GONE_REASON };
    }

    if (APP_ERRORS.includes(providerError)) {
      await alertRefused(row, { providerId, reason: providerError }, error);
    }

    throw error;
  }
}
