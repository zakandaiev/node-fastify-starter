import {
  assertIdempotencyConfig,
  createIdempotencyGuard,
  IDEMPOTENCY_CLAIM,
  IDEMPOTENCY_KEY,
} from '#core/idempotency/index.js';
import { IDEMPOTENCY_DECORATOR } from '#core/schema/route.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import fp from 'fastify-plugin';

function createKeyCheck(guard) {
  return async function refuseMalformedKey(request) {
    guard.checkKey(request);

    return true;
  };
}

function sendReplay(reply, { statusCode, body }) {
  reply.code(statusCode);

  if (body === null) {
    return reply.send();
  }

  return reply.type(MEDIA_TYPE.JSON_UTF8).send(body);
}

async function claimOrReplay(guard, request, reply, done) {
  try {
    const replay = await guard.claim(request);

    if (replay !== null) {
      sendReplay(reply, replay);

      return true;
    }
  } catch (error) {
    done(error);

    return false;
  }

  done();

  return true;
}

// A callback hook that never hands its promise to Fastify: the handler runs only through done(), which a replay never
// calls. An async hook returning the reply would let the handler run when the client cuts a replay it gets as a stream.
function createClaimHook(guard) {
  return function claimKey(request, reply, done) {
    claimOrReplay(guard, request, reply, done);
  };
}

function createOutcomeHook(guard) {
  return function keepOutcome(request, reply, payload, done) {
    guard.settle(request, reply.statusCode, payload);
    done(null, payload);
  };
}

function createReleaseHook(guard) {
  return function releaseUnsettled(request, reply, done) {
    guard.release(request);
    done();
  };
}

// The key is checked behind the limiter, auth and the guard of scopes, and before the captcha, whose plugin comes next: a
// malformed key spends no check. The outcome is read before the onSend of compress, which an earlier plugin has put there.
function guardRoute(routeOptions, hooks) {
  if (routeOptions.security?.idempotency !== true) {
    return false;
  }

  routeOptions.onRequest = [...[routeOptions.onRequest ?? []].flat(), hooks.checkKey];
  routeOptions.preHandler = [hooks.claimKey, ...[routeOptions.preHandler ?? []].flat()];
  routeOptions.onSend = [hooks.keepOutcome, ...[routeOptions.onSend ?? []].flat()];
  routeOptions.onResponse = [...[routeOptions.onResponse ?? []].flat(), hooks.releaseUnsettled];

  return true;
}

async function useIdempotency(fastify) {
  const { idempotency, db } = fastify.config;

  assertIdempotencyConfig(idempotency, db);
  fastify.decorateRequest(IDEMPOTENCY_DECORATOR, null);
  fastify.decorateRequest(IDEMPOTENCY_KEY, null);
  fastify.decorateRequest(IDEMPOTENCY_CLAIM, null);

  const guard = createIdempotencyGuard({ config: idempotency, redis: fastify.redis });
  const hooks = {
    checkKey: createKeyCheck(guard),
    claimKey: createClaimHook(guard),
    keepOutcome: createOutcomeHook(guard),
    releaseUnsettled: createReleaseHook(guard),
  };

  fastify.addHook('onRoute', (routeOptions) => guardRoute(routeOptions, hooks));
}

export default fp(useIdempotency, { name: 'idempotency' });
