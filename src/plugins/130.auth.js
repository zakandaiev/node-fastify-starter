import { assertApiKeyConfig, authenticateKeyOrToken } from '#core/auth/api-key.js';
import { authenticate } from '#core/auth/authenticate.js';
import { watchRevokedSessions } from '#core/auth/registry.js';
import { AUTH_DECORATOR } from '#core/schema/route.js';
import fp from 'fastify-plugin';

// Behind the onRequest hooks of the route, of its folder and of the plugins before this one, such as the limiter: a
// request without a token is counted too, and none of those hooks reads request.user. The list is a new one: its
// author may share theirs between routes.
function guardRoute(routeOptions) {
  const { security } = routeOptions;

  if (security?.auth !== true) {
    return false;
  }

  const hook = security.apiKey === true
    ? authenticateKeyOrToken
    : authenticate;

  routeOptions.onRequest = [...[routeOptions.onRequest ?? []].flat(), hook];

  return true;
}

async function useAuth(fastify) {
  assertApiKeyConfig(fastify.config.apiKey);
  fastify.decorateRequest('user', null);
  fastify.decorateRequest('session', null);
  fastify.decorateRequest('apiKey', null);
  fastify.decorateRequest(AUTH_DECORATOR, null);
  fastify.addHook('onRoute', guardRoute);
  watchRevokedSessions(fastify.context);
}

export default fp(useAuth, { name: 'auth' });
