import { listenToRevokedSessions } from '#core/auth/registry.js';
import { createContext } from '#core/context/index.js';
import { readWakeMessage, REALTIME_WAKE_CHANNEL } from '#core/realtime/bus.js';
import { createRealtimeHub } from '#core/realtime/hub.js';
import { assertRealtimeConfig } from '#core/realtime/settings.js';
import { ERROR_CODE } from '#enums/error-code.js';
import fp from 'fastify-plugin';

const UNREADABLE_MESSAGE = 'A wake of the streams cannot be read';

// The handler runs outside any context, as the bus calls it: it only tells the hub whose streams to wake.
function createWakeHandler(fastify, hub) {
  return function wakeUserStreams(message) {
    const userId = readWakeMessage(message);

    if (userId === null) {
      fastify.log.warn(UNREADABLE_MESSAGE);

      return false;
    }

    return hub.wake(userId);
  };
}

// The streams of the process. Their close comes after that of the closing plugin, which refuses a new one by then, and
// ends each stream before server.close() waits for its connection.
async function useRealtime(fastify) {
  assertRealtimeConfig(fastify.config);

  const hub = createRealtimeHub({ config: fastify.config, log: fastify.log });

  fastify.decorate('realtime', hub);
  fastify.context = createContext({ ...fastify.context, realtime: hub });

  const unsubscribe = fastify.redis.subscribe(REALTIME_WAKE_CHANNEL, createWakeHandler(fastify, hub));
  const stopListening = listenToRevokedSessions(fastify.context, (sid) => hub.endSession(sid, ERROR_CODE.SESSION_REVOKED));

  // No value comes back from onReady and preClose: Fastify takes it for an error of the start or of the close.
  fastify.addHook('onReady', async () => {
    hub.start(fastify.context);
  });
  fastify.addHook('preClose', async () => {
    await hub.close();
  });
  fastify.addHook('onClose', async () => {
    unsubscribe();
    stopListening();
  });
}

export default fp(useRealtime, { name: 'realtime' });
