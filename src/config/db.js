export function createDbConfig(env) {
  return Object.freeze({
    host: env.APP_DATABASE_HOST,
    port: env.APP_DATABASE_PORT,
    database: env.APP_DATABASE_NAME,
    user: env.APP_DATABASE_USER,
    password: env.APP_DATABASE_PASSWORD,

    caFile: env.APP_DATABASE_CA ?? null,

    // The pools of every process (API replicas, worker) plus the migrator must stay below max_connections.
    connectionLimit: 10,
    queueLimit: 50,
    connectTimeout: '4s',

    statementTimeout: '3s',
    slowQueryThreshold: '1s',

    // The server counts it in whole seconds.
    lockWaitTimeout: '5s',

    transactionTimeout: '30s',

    // Between two kills of a statement that a signal stops. Above the time an answer of the server is on its way: when
    // an idle session has brought none from one kill to the next, the driver takes it that the server has sent none.
    killInterval: '0.5s',

    verifyTimeout: '10s',
    closeTimeout: '5s',

    // Below the minutes after which a NAT or a balancer drops an idle connection.
    keepAliveDelay: '30s',

    // Without migrationTableLockTimeout a statement of a migration file waits a day for a table another session holds,
    // with every query on the table behind it.
    migrationLockTimeout: '5m',
    migrationTableLockTimeout: '1m',

    // The server closes an idle connection after this wait_timeout, and the lock of the migrator goes with it.
    migrationIdleTimeout: '1d',
    migrationReferencePrefix: 'migration_verify_',

    migrationReferenceStaleAfter: '1d',
  });
}
