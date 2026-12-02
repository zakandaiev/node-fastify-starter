import { assertDurations, convertStringToMs } from '#utils/date.js';
import { isSpreadRatio } from '#utils/random.js';
import { isObject, isPositiveInteger } from '#utils/type.js';

const DURATION_KEYS = Object.freeze(['heartbeatInterval', 'reconnectDelay', 'closeReconnectWindow', 'catchUpInterval', 'closeTimeout']);
const COUNT_KEYS = Object.freeze(['replayMaxRows', 'catchUpBatchSize', 'dbConcurrency', 'maxConnections', 'maxConnectionsPerUser', 'maxBufferedBytes']);
const SPREAD_KEYS = Object.freeze(['reconnectSpread', 'catchUpSpread']);

const SOCKET_DURATION_KEYS = Object.freeze(['messageWindow']);
const SOCKET_COUNT_KEYS = Object.freeze(['maxMessageBytes', 'maxFragments', 'maxBufferedChunks', 'maxMessages']);

function assertSocketSection(socket) {
  if (!isObject(socket)) {
    throw new TypeError('config.realtime requires socket to be an object');
  }

  assertDurations(socket, SOCKET_DURATION_KEYS, 'config.realtime.socket');

  if (!SOCKET_COUNT_KEYS.every((key) => isPositiveInteger(socket[key]))) {
    throw new TypeError(`config.realtime.socket requires ${SOCKET_COUNT_KEYS.join(', ')} to be positive integers`);
  }

  return true;
}

// For the plugins of the streams and of the sockets, when they are registered: a value nobody can read would fail on the
// day it is read.
export function assertRealtimeConfig(config) {
  const { realtime, app } = config ?? {};

  if (!realtime || !app) {
    throw new TypeError('assertRealtimeConfig(config) requires the result of createConfig()');
  }

  assertDurations(realtime, DURATION_KEYS, 'config.realtime');

  if (!COUNT_KEYS.every((key) => isPositiveInteger(realtime[key]))) {
    throw new TypeError(`config.realtime requires ${COUNT_KEYS.join(', ')} to be positive integers`);
  }

  if (!SPREAD_KEYS.every((key) => isSpreadRatio(realtime[key]))) {
    throw new TypeError(`config.realtime requires ${SPREAD_KEYS.join(', ')} to be at least 0 and below 1`);
  }

  if (realtime.maxConnectionsPerUser > realtime.maxConnections) {
    throw new TypeError('config.realtime requires maxConnectionsPerUser to be at most maxConnections');
  }

  // The closing plugin cuts what is still open at its own deadline, without the retry hint of the streams.
  if (convertStringToMs(realtime.closeTimeout) >= convertStringToMs(app.closeTimeout)) {
    throw new TypeError('config.realtime requires closeTimeout to be shorter than config.app.closeTimeout');
  }

  assertSocketSection(realtime.socket);

  return true;
}

// A row a read cannot see yet commits within db.transactionTimeout of the INSERT that wrote its created_at, and the clock
// of the database may step back by worker.clockSkew meanwhile: a later read reaches it that far back from the newest row
// it has sent.
export function readReplayOverlapMs(config) {
  return convertStringToMs(config.db.transactionTimeout) + convertStringToMs(config.worker.clockSkew);
}
