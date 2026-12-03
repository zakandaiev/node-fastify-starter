import { toCodeChallenge } from '#core/auth/oauth/provider.js';
import { readInTime } from '#core/auth/read.js';
import { createSession, SESSION_TRANSACTION } from '#core/auth/session.js';
import { lockUsers } from '#core/auth/user.js';
import { getContext } from '#core/context/index.js';
import { deleteByIds } from '#core/db/index.js';
import { createQuery } from '#core/db/query.js';
import { isInTransaction, withTransaction } from '#core/db/transaction.js';
import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { TABLE } from '#enums/table.js';
import { convertStringToMicroseconds, isPositiveDuration } from '#utils/date.js';
import { sha256, timingSafeEqual } from '#utils/hash.js';
import { assertUuid, uuidv7 } from '#utils/id.js';
import { isToken, randomToken, TOKEN_LENGTH } from '#utils/random.js';
import { isFunction, isObject, isPositiveInteger } from '#utils/type.js';

const HTTPS_PROTOCOL = 'https:';

const INSERT_SQL = `
  INSERT INTO sign_in_codes (id, user_id, code_hash, code_challenge, expires_at)
  VALUES (:id, :userId, :codeHash, :codeChallenge, CURRENT_TIMESTAMP(3) + INTERVAL :ttlMicroseconds MICROSECOND)
`;

// By the clock of the database, as the delete of the exchange and the cleanup judge a code.
const LIVE_SQL = `
  SELECT id, user_id, code_challenge
  FROM sign_in_codes
  WHERE code_hash = :codeHash AND expires_at > CURRENT_TIMESTAMP(3)
`;

// By the primary key: the cleanup locks old rows through idx_sign_in_codes_expires and their primary key, and a write
// that reached them through another index first would take the locks in the reverse order.
const SPEND_SQL = 'DELETE FROM sign_in_codes FORCE INDEX (PRIMARY) WHERE id = :id AND expires_at > CURRENT_TIMESTAMP(3)';

const LOCK_EXPIRED_SQL = `
  SELECT id
  FROM sign_in_codes FORCE INDEX (idx_sign_in_codes_expires)
  WHERE expires_at < CURRENT_TIMESTAMP(3) - INTERVAL :keepMicroseconds MICROSECOND
  ORDER BY expires_at, id
  LIMIT :limit
  FOR UPDATE SKIP LOCKED
`;

const EXCHANGE_SIGNATURE = 'exchangeSignInCode({ code, verifier, client, isAbandoned })';

export function readNativeSettings(config) {
  const { redirectUris, codeTtl } = config.oauth.native;

  return redirectUris.length
    ? { redirectUris, codeTtl }
    : null;
}

// At the start of the auth routes: an app link on a host that serves the pages of the site would hand the code of a
// sign-in to the scripts of those pages.
export function assertNativeSettings(config) {
  const origin = config.oauth.native.redirectUris
    .map((uri) => new URL(uri))
    .filter((url) => url.protocol === HTTPS_PROTOCOL)
    .map((url) => url.origin)
    .find((uriOrigin) => config.cors.allowedOrigins.includes(uriOrigin));

  if (origin !== undefined) {
    throw new TypeError(`config.oauth.native names a deep link of ${origin}, an origin of config.cors.allowedOrigins: the pages of the site would read the code of a sign-in there`);
  }

  return true;
}

// For the last step of a sign-in of a native app, inside its transaction: the code goes back once, in the deep link, and
// the row keeps its hash alone. The clock of the database ends it, as it judges it.
export async function issueSignInCode({ userId, codeChallenge } = {}) {
  const signature = 'issueSignInCode({ userId, codeChallenge })';

  assertUuid(userId, signature, 'a user');

  if (!isToken(codeChallenge)) {
    throw new TypeError(`${signature} requires the code challenge of the app: the SHA-256 of its verifier in base64url, ${TOKEN_LENGTH} characters`);
  }

  if (!isInTransaction()) {
    throw new Error(`${signature} runs inside withTransaction(), with the sign-in it hands over`);
  }

  const code = randomToken();

  await createQuery(INSERT_SQL, {
    id: uuidv7(),
    userId,
    codeHash: sha256(code),
    codeChallenge,
    ttlMicroseconds: convertStringToMicroseconds(getContext().config.oauth.native.codeTtl),
  }).execute();

  return { code };
}

async function readLiveCode(code) {
  return (await createQuery(LIVE_SQL, { codeHash: sha256(code) }, { isTimeLimited: true }).execute()).fetch();
}

// The user first, as every flow of a session locks it: of two exchanges of one code the second waits here, and then
// finds the code spent. A client that has gone would never get its pair: the rollback leaves the code to its retry.
async function spendCode(row, { client, isAbandoned }) {
  await lockUsers([row.userId]);

  if ((await createQuery(SPEND_SQL, { id: row.id }).execute()).affectedRows() === 0) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  const issued = await createSession({ userId: row.userId, client });

  if (isAbandoned()) {
    throw new AppError(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR);
  }

  return issued;
}

// One 401 for a code that is unknown, has expired or been spent, and for a verifier that is not the one of its challenge:
// the answer tells nothing of the code. A wrong verifier leaves the code live, so whoever has seen the deep link alone
// cannot spend the code of the app. 403 for a user who is blocked; 503 for a client that went before its answer.
export async function exchangeSignInCode({
  code,
  verifier,
  client,
  isAbandoned,
} = {}) {
  if (!isToken(code) || !isObject(client) || !isFunction(isAbandoned)) {
    throw new TypeError(`${EXCHANGE_SIGNATURE} requires the code of the deep link, the client of the request, readClient(request), and isAbandoned(), which tells whether it has gone`);
  }

  const challenge = toCodeChallenge(verifier);
  const row = await readInTime(() => readLiveCode(code));

  if (row === null || !timingSafeEqual(challenge, row.codeChallenge)) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  return withTransaction(() => spendCode(row, { client, isAbandoned }), SESSION_TRANSACTION);
}

async function deleteExpired(keepMicroseconds, limit) {
  const rows = (await createQuery(LOCK_EXPIRED_SQL, { keepMicroseconds, limit }).execute()).fetchAll();

  return deleteByIds(TABLE.SIGN_IN_CODES, rows.map((row) => row.id));
}

// By expires_at alone: a code that was spent is gone already.
export async function deleteExpiredSignInCodes({ keepFor, limit } = {}) {
  if (!isPositiveDuration(keepFor) || !isPositiveInteger(limit)) {
    throw new TypeError('deleteExpiredSignInCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer');
  }

  const keepMicroseconds = convertStringToMicroseconds(keepFor);

  return withTransaction(() => deleteExpired(keepMicroseconds, limit), SESSION_TRANSACTION);
}
