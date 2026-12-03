import { isSessionAlive, isSessionKnownRevoked } from '#core/auth/registry.js';
import { readAccessToken, verifyAccessToken } from '#core/auth/token.js';
import { AppError } from '#core/error/index.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { freezeDeep } from '#utils/object.js';

// The options of an AppError of a refused token, session or API key.
export const AUTH_CHALLENGE = freezeDeep({ headers: { [HEADER.WWW_AUTHENTICATE]: 'Bearer' } });

export async function authenticateRequest(request) {
  const claims = verifyAccessToken(readAccessToken(request));

  if (claims === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, AUTH_CHALLENGE);
  }

  if (!(await isSessionAlive(claims.sid))) {
    throw new AppError(ERROR_CODE.SESSION_REVOKED, AUTH_CHALLENGE);
  }

  return freezeDeep({
    user: { id: claims.userId, scopes: claims.scopes },
    session: { id: claims.sid },
  });
}

// By the memory of this process alone, for a connection that opens after its request has passed authenticate():
// a session revoked in between is refused as authenticate() refuses it.
export function assertSessionNotRevoked(services, sid) {
  if (isSessionKnownRevoked(services, sid)) {
    throw new AppError(ERROR_CODE.SESSION_REVOKED, AUTH_CHALLENGE);
  }

  return true;
}

// What a user is answered is theirs alone, also in a cache that keeps whatever it is not told not to. A handler may
// name another policy.
export async function authenticate(request, reply) {
  const { user, session } = await authenticateRequest(request);

  request.user = user;
  request.session = session;
  reply.header(HEADER.CACHE_CONTROL, CACHE_CONTROL.NO_STORE);

  return true;
}
