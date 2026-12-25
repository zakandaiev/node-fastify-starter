import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { CONNECTION_CLOSE, HEADER } from '#enums/header.js';
import { convertStringToMs } from '#utils/date.js';
import { isFunction } from '#utils/type.js';
import fp from 'fastify-plugin';

const EXPIRED_MESSAGE = 'The close stopped waiting for the handlers still running';

function createState() {
  return {
    isClosing: false,
    runningCount: 0,
    idle: null,
    expired: Promise.withResolvers(),
    timer: null,
  };
}

async function watchHandler(state, settling) {
  state.runningCount += 1;

  try {
    await settling;
  } catch {
    // Fastify answers the failure: the watch only waits for it.
  } finally {
    state.runningCount -= 1;

    if (state.runningCount === 0) {
      state.idle?.resolve(true);
    }
  }
}

// Fastify settles a reply once its answer is sent, and never when the response closes before its end. A handler that
// has returned its reply, or awaits it, runs nothing meanwhile: it is watched again when the reply settles.
function watchReply(reply, watchAgain) {
  const { promise, resolve } = Promise.withResolvers();
  const { then } = reply;

  reply.then = function waitForAnswer(...callbacks) {
    resolve(true);

    return then.apply(reply, callbacks.map((callback) => function settleReply(...args) {
      watchAgain();
      callback(...args);
    }));
  };

  return promise;
}

// A handler whose client has left runs on after server.close(): its next statement would meet a closed pool. A thenable
// is taken up once, so one that starts its work in then() does not run a second time for the watch.
function trackHandler(state, handler) {
  return function runTrackedHandler(request, reply) {
    let settling = null;
    const whenGiven = watchReply(reply, () => watchHandler(state, settling));
    const result = handler.call(this, request, reply);

    if (!isFunction(result?.then)) {
      return result;
    }

    settling = Promise.resolve(result);
    watchHandler(state, Promise.race([settling, whenGiven]));

    return settling;
  };
}

function createHandlerTracker(state) {
  return function trackRouteHandler(routeOptions) {
    routeOptions.handler = trackHandler(state, routeOptions.handler);
  };
}

// Node stops enforcing requestTimeout once its close has begun: a stalled upload would hold the close for good.
function expire(fastify, state, isListening) {
  if (isListening) {
    fastify.server.closeAllConnections();
  }

  state.expired.resolve(true);
}

function createCloseStart(fastify, state) {
  const closeMs = convertStringToMs(fastify.config.app.closeTimeout);

  return function startClose() {
    const isListening = fastify.server.listening;

    state.isClosing = true;
    state.timer = setTimeout(() => expire(fastify, state, isListening), closeMs);
    state.timer.unref();
  };
}

function createClosingGuard(state) {
  return async function refuseWhileClosing() {
    if (!state.isClosing) {
      return false;
    }

    throw new AppError(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR);
  };
}

// Node keeps the connection of a request that was under way when the close began: after its answer it would hold
// server.close() for keepAliveTimeout.
function createConnectionCloser(state) {
  return function closeConnection(request, reply, payload, done) {
    if (state.isClosing) {
      reply.header(HEADER.CONNECTION, CONNECTION_CLOSE);
    }

    done(null, payload);
  };
}

function createHandlerWait(fastify, state) {
  const { closeTimeout } = fastify.config.app;

  return async function waitForHandlers() {
    if (state.runningCount > 0) {
      state.idle = Promise.withResolvers();
      await Promise.race([state.idle.promise, state.expired.promise]);
    }

    clearTimeout(state.timer);

    if (state.runningCount > 0) {
      fastify.log.warn({ runningHandlers: state.runningCount, closeTimeout }, EXPIRED_MESSAGE);
    }
  };
}

// After CORS, so a browser reads the 503, and before the origin check, the limiter, auth and the guard. Its onClose
// comes after that of the db plugin, so it runs first: the pool closes once the handlers have ended.
async function useClosing(fastify) {
  const state = createState();

  fastify.addHook('onRoute', createHandlerTracker(state));
  fastify.addHook('preClose', createCloseStart(fastify, state));
  fastify.addHook('onRequest', createClosingGuard(state));
  fastify.addHook('onSend', createConnectionCloser(state));
  fastify.addHook('onClose', createHandlerWait(fastify, state));
}

export default fp(useClosing, { name: 'closing' });
