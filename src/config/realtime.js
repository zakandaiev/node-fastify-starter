export function createRealtimeConfig() {
  return Object.freeze({
    // A comment goes down every open stream this often, and a ping to every socket, which is cut once it misses a pong:
    // below the minute a proxy waits for a byte of an answer (proxy_read_timeout of nginx) before it cuts the connection.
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

    // Above these a new stream or socket is refused: 503 for the process, 429 for one user in it.
    maxConnections: 5000,
    maxConnectionsPerUser: 10,

    // The bytes a stream or a socket may hold for a client that does not read them: past it the connection is cut, and
    // the page comes back, a stream with its id.
    maxBufferedBytes: 256 * 1024,

    // How long a close waits for the streams and sockets it has ended: below config.app.closeTimeout. ws takes it as
    // well, as the time a socket waits for its peer to answer a close.
    closeTimeout: '1s',

    socket: Object.freeze({
      // A message at most this large, as config.app.bodyLimit for a body: past it ws closes the socket with 1009.
      maxMessageBytes: 16 * 1024,

      // ws keeps every fragment and every unparsed chunk of a message as an object of its own: past these it closes the
      // socket with 1008, where its defaults let a message of 16 KiB sent byte by byte hold about 2 MiB.
      maxFragments: 64,
      maxBufferedChunks: 1024,

      // The messages a socket may send in messageWindow, and the most it may have in progress: past either, 1008.
      maxMessages: 60,
      messageWindow: '10s',
    }),
  });
}
