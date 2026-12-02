import { reportFailure } from '#core/alert/failure.js';
import { findContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { assertRealtimeConfig } from '#core/realtime/settings.js';
import { admitSocket } from '#core/realtime/socket.js';
import { SOCKET_DECORATOR } from '#core/schema/route.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { SOCKET_CLOSE_CODE } from '#enums/socket.js';
import { convertStringToMs } from '#utils/date.js';
import { isWebSocketUpgrade } from '#utils/header.js';
import websocket from '@fastify/websocket';
import fp from 'fastify-plugin';

const HANDLER_FAILED_MESSAGE = 'A socket failed to open';
const SOCKET_ERROR_MESSAGE = 'A socket closed on an error';

// Node gives a request to the listeners of "upgrade" by this test. By default any Upgrade header goes there, and ws
// answers an h2c GET or a POST with its own raw 400 or 405; once the close has taken the listener away, nothing would.
// Behind an answer still under way on its connection, the plugin could not take the socket and nobody would answer:
// such an upgrade is served as a plain request, after that answer.
function shouldUpgrade(request) {
  // eslint-disable-next-line no-underscore-dangle -- Node shows the response in flight of a socket in no other way
  return isWebSocketUpgrade(request) && this.listenerCount('upgrade') > 0 && !request.socket._httpMessage;
}

// An HTTP server keeps a socket half open until its peer ends it, which nobody would read here: the answer goes out
// first, then the socket.
function endSocket(socket) {
  if (!socket || socket.destroyed) {
    return false;
  }

  socket.end(() => socket.destroy());

  return true;
}

// Nothing reads an upgraded socket once Node has handed it over, so an answer of HTTP must end it, or it outlives its
// client and holds the close of the app. The router answers a URL it cannot read, or a param past maxParamLength,
// before any hook, where the onResponse of the plugin never runs: the plugin routes each upgrade through this.
function endAnsweredUpgrades(fastify) {
  const { routing } = fastify;

  fastify.routing = function routeUpgrade(request, response) {
    const { socket } = response;

    if (isWebSocketUpgrade(request)) {
      response.once('finish', () => endSocket(socket));
    }

    return routing.call(this, request, response);
  };
}

// The default of the plugin sends 1005 and calls done twice: the hub closes the sockets themselves, with 1001.
function createSocketServerClose(fastify) {
  return function closeSocketServer(done) {
    fastify.websocketServer.close();
    done();
  };
}

// Every error ws emits comes once the socket is closing: it has sent the close of a broken frame, or given up a connection
// it could not write to, and a cut would turn its 1009 into a 1006. An open socket means the handler of the kit threw.
function createSocketErrorHandler(fastify) {
  return function handleSocketError(error, socket, request) {
    if (socket.readyState !== socket.OPEN) {
      request.log.warn({ err: error }, SOCKET_ERROR_MESSAGE);

      return false;
    }

    request.log.error({ err: error }, HANDLER_FAILED_MESSAGE);
    runInContext(findContext() ?? fastify.context, () => reportFailure(request, error));
    socket.close(SOCKET_CLOSE_CODE.INTERNAL_ERROR, ERROR_CODE.SERVER_ERROR);

    return true;
  };
}

// A subprotocol is refused before the upgrade: ws would echo the first one asked for, and the page would take it as
// spoken.
function refuseSubprotocol(request) {
  if (request.headers[HEADER.SEC_WEBSOCKET_PROTOCOL] !== undefined) {
    throw new AppError(ERROR_CODE.BAD_REQUEST_ERROR);
  }

  return false;
}

// A socket route answers an upgrade alone, and any other route anything but one: otherwise the plugin gives a plain GET
// of a socket route an empty 404, and an upgrade of another route a 101 it closes at once. An upgrade a hook held into
// the close meets the closed hub in admitSocket(), before ws would answer its own bare 503.
function wrapHandler(routeOptions) {
  const { handler } = routeOptions;
  const isSocketRoute = routeOptions.websocket === true;

  routeOptions.handler = function serveRoute(request, reply) {
    if (request.ws !== isSocketRoute) {
      throw new AppError(ERROR_CODE.NOT_FOUND_ERROR);
    }

    if (isSocketRoute) {
      refuseSubprotocol(request);
      admitSocket(request, reply);
    }

    return handler.call(this, request, reply);
  };
}

// Before every plugin that may refuse a request: the onRequest hook of the plugin marks an upgrade first, so its
// onResponse destroys the socket of a refusal, which would otherwise hold the close of the app for good.
async function useWebsocket(fastify) {
  const { realtime } = fastify.config;

  assertRealtimeConfig(fastify.config);
  fastify.server.shouldUpgradeCallback = shouldUpgrade;
  fastify.decorateRequest(SOCKET_DECORATOR, null);
  endAnsweredUpgrades(fastify);

  await fastify.register(websocket, {
    options: {
      maxPayload: realtime.socket.maxMessageBytes,
      maxFragments: realtime.socket.maxFragments,
      maxBufferedChunks: realtime.socket.maxBufferedChunks,
      perMessageDeflate: false,
      closeTimeout: convertStringToMs(realtime.closeTimeout),
    },
    preClose: createSocketServerClose(fastify),
    errorHandler: createSocketErrorHandler(fastify),
  });

  // After the hook of the plugin: this wraps the wrapper it puts on every route.
  fastify.addHook('onRoute', wrapHandler);
}

export default fp(useWebsocket, { name: 'websocket' });
