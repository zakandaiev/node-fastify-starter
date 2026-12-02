export function createRealtimeConfig() {
  return Object.freeze({
    // A comment goes down every open stream this often: below the minute a proxy waits for a byte of an answer
    // (proxy_read_timeout of nginx) before it cuts the connection.
    heartbeatInterval: '25s',

    // How long a browser waits before it opens a dropped stream again, moved by up to reconnectSpread of itself either
    // way, and at a shutdown by a random part of closeReconnectWindow on top: the streams of a deploy come back spread out.
    reconnectDelay: '3s',
    reconnectSpread: 0.5,
    closeReconnectWindow: '10s',

    // The rows of a feed a stream sends in one go: a gap above it is a reset, and the page reads its list again.
    replayMaxRows: 100,

    // A look for the rows no wake told of, as config.worker.pollInterval: a wake rides pub/sub, which loses its messages
    // while Redis or the subscriber connection is away. One read covers the users of up to catchUpBatchSize streams.
    catchUpInterval: '30s',
    catchUpSpread: 0.2,
    catchUpBatchSize: 500,

    // The reads of every stream of a process take this many connections of the pool at most: the streams a deploy sends
    // back wait in the process, not in the queue of the pool.
    dbConcurrency: 2,

    // Above these a new stream is refused: 503 for the process, 429 for one user in it.
    maxConnections: 5000,
    maxConnectionsPerUser: 10,

    // The bytes a stream may hold for a client that does not read them: past it the stream is cut, and the page comes
    // back with its id.
    maxBufferedBytes: 256 * 1024,

    // How long a close waits for the streams it has ended: below config.app.closeTimeout.
    closeTimeout: '1s',
  });
}
