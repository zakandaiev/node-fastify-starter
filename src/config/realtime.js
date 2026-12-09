export function createRealtimeConfig() {
  return Object.freeze({
    // Below the minute a proxy waits for a byte of an answer before it cuts the connection (proxy_read_timeout of nginx).
    heartbeatInterval: '25s',

    reconnectDelay: '3s',
    reconnectSpread: 0.5,
    closeReconnectWindow: '10s',

    replayMaxRows: 100,

    // A wake rides Redis pub/sub, which loses its messages while Redis or the subscriber connection is away.
    catchUpInterval: '30s',
    catchUpSpread: 0.2,
    catchUpBatchSize: 500,

    dbConcurrency: 2,

    maxConnections: 5000,
    maxConnectionsPerUser: 10,

    maxBufferedBytes: 256 * 1024,

    // Below config.app.closeTimeout. ws takes it too, as the time a socket waits for its peer to answer a close.
    closeTimeout: '1s',

    socket: Object.freeze({
      maxMessageBytes: 16 * 1024,

      // ws keeps every fragment and every unparsed chunk of a message as an object of its own: past these it closes the
      // socket with 1008, where its defaults let a message of 16 KiB sent byte by byte hold about 2 MiB.
      maxFragments: 64,
      maxBufferedChunks: 1024,

      maxMessages: 60,
      messageWindow: '10s',
    }),
  });
}
