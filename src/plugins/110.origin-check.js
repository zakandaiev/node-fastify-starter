import { AppError } from '#core/error/index.js';
import { CROSS_SITE_ORIGINS_CONFIG } from '#core/schema/route.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { MUTATING_METHODS } from '#enums/http-method.js';
import { isWebSocketUpgrade, readRequestOrigin } from '#utils/header.js';
import fp from 'fastify-plugin';

function isAllowedOrigin(request, origin) {
  return request.server.config.cors.allowedOrigins.includes(origin)
    || request.routeOptions.config?.[CROSS_SITE_ORIGINS_CONFIG]?.includes(origin) === true;
}

// An upgrade is a GET any page may open with the cookies of its user. Whatever the path: the router matches the decoded
// path, and a condition on "/api" would let "/%61pi/..." through.
async function refuseForeignOrigin(request) {
  if (!MUTATING_METHODS.includes(request.method) && !isWebSocketUpgrade(request)) {
    return false;
  }

  const origin = readRequestOrigin(request.headers);

  if (origin === null || isAllowedOrigin(request, origin)) {
    return false;
  }

  throw new AppError(ERROR_CODE.ORIGIN_ERROR);
}

// The hook reads the config of a route, where its custom options are not: the origins of other sites a route takes,
// such as the page of a provider that posts its answer, are copied there.
function allowCrossSiteOrigins(routeOptions) {
  const origins = routeOptions.security?.crossSiteOrigins;

  if (origins === undefined) {
    return false;
  }

  routeOptions.config = { ...routeOptions.config, [CROSS_SITE_ORIGINS_CONFIG]: Object.freeze([...origins]) };

  return true;
}

async function useOriginCheck(fastify) {
  fastify.addHook('onRoute', allowCrossSiteOrigins);
  fastify.addHook('onRequest', refuseForeignOrigin);
}

export default fp(useOriginCheck, { name: 'origin-check' });
