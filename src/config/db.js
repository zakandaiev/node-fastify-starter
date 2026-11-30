export function createDbConfig(env) {
  return Object.freeze({
    host: env.APP_DATABASE_HOST,
    port: env.APP_DATABASE_PORT,
    database: env.APP_DATABASE_NAME,
    user: env.APP_DATABASE_USER,
    password: env.APP_DATABASE_PASSWORD,

    // The PEM file of the CA the certificate of the server must chain to, for TLS with the name checked; null: plain TCP.
    caFile: env.APP_DATABASE_CA ?? null,

    // The pools of every process (API replicas, worker) plus the migrator must stay below max_connections.
    connectionLimit: 10,
    queueLimit: 50,
    connectTimeout: '4s',

    statementTimeout: '3s',
    slowQueryThreshold: '1s',

    // How long a statement waits for a row or a table another session holds, in whole seconds, before it fails.
    lockWaitTimeout: '5s',

    // A transaction whose function has not settled by then fails, and its connection is closed: one that never
    // settles would keep a connection of the pool for good.
    transactionTimeout: '30s',

    // The check of the server at the start gives up then, on a server that greets and never answers: the process
    // stops instead of hanging. A close waits that long for the statements under way, then cuts their connections.
    verifyTimeout: '10s',
    closeTimeout: '5s',

    // TCP keepalive of a connection that waits: a NAT or a balancer that drops an idle connection after minutes keeps
    // it, and a host that vanished is found sooner than after the two hours of the system default.
    keepAliveDelay: '30s',

    // The first is how long a migrator waits for another one, the second how long a statement of a migration
    // file waits for a table another session holds: without it that is a day, with every query on the table behind it.
    migrationLockTimeout: '5m',
    migrationTableLockTimeout: '1m',

    // How long the connection that holds the lock of a migrator may stand idle while a file runs: the server
    // closes it after its own wait_timeout otherwise, and the lock goes with it.
    migrationIdleTimeout: '1d',
    migrationReferencePrefix: 'migration_verify_',

    // A reference database of "verify" older than this was left by a run that was killed: the next run drops it.
    migrationReferenceStaleAfter: '1d',
  });
}
