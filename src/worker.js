import { readArgs } from '#config/arg.js';
import { initEnv } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { assertAlertConfig, closeRedisAfterAlerts, logAlertChannels } from '#core/alert/index.js';
import { assertOauthConfig } from '#core/auth/oauth/provider.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createDb } from '#core/db/index.js';
import { assertMigrated } from '#core/db/migrator.js';
import { createHealthRegistry, createSchedulerCheck, listServiceChecks } from '#core/health/index.js';
import { startHealthServer } from '#core/health/server.js';
import { createLogger } from '#core/logger/index.js';
import { listEnabledChannels } from '#core/notification/channels/index.js';
import { assertNotificationConfig } from '#core/notification/providers/index.js';
import { handleFatalErrors } from '#core/process/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { assertScheduleConfig, startScheduler } from '#core/scheduler/index.js';
import { createStorage } from '#core/storage/index.js';
import { assertUploadConfig } from '#core/upload/options.js';
import { assertVerificationConfig } from '#core/verification/index.js';
import { assertWorkerConfig, startWorker } from '#core/worker/index.js';
import { mapSeries, settleAll, withTimeout } from '#utils/async.js';
import { convertStringToMs } from '#utils/date.js';

const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'];
const FATAL_REASON = 'fatal error';
const FAILED_START_REASON = 'failed start';
const EXIT_FAILED = 1;

const HEALTH_MESSAGE = 'Health server is listening';
const HEALTH_OFF_MESSAGE = 'Health server is off: no port is set (APP_HEALTH_PORT or --port)';

const config = createConfig(initEnv());
const args = readArgs(['port', 'host']);
const log = createLogger(config.logger);

assertWorkerConfig(config);
assertNotificationConfig(config);
assertScheduleConfig(config);
assertAlertConfig(config.alert);
assertUploadConfig(config.upload);
assertVerificationConfig(config);

// The worker signs the client secret that revokes the grant of a deleted user: a key set wrong stops it here, as it stops
// the API.
assertOauthConfig(config.oauth);

// The services of the app, made by the same factories as its plugins make them: none of them connects yet.
const db = createDb(config.db);
const clients = createRedisClients(config.redis, { log });
const storage = createStorage(config.upload.storage, { baseUrl: config.app.url });
const context = createContext({
  config,
  log,
  db,
  ...clients,
  storage,
});

const state = {
  health: null,
  worker: null,
  scheduler: null,
  starting: null,
  isStopping: false,
};

// The checks of the app and the scheduler, which is down until it has started: the health server comes before it.
const healthRegistry = createHealthRegistry([
  ...listServiceChecks(context),
  createSchedulerCheck(() => state.scheduler, config.schedule),
], { timeout: config.app.healthCheckTimeout, log });

async function openHealthServer() {
  const port = args.port ?? config.worker.healthPort;

  if (port === null) {
    log.info({ health: { port } }, HEALTH_OFF_MESSAGE);

    return null;
  }

  const health = await startHealthServer({
    port,
    host: args.host ?? config.app.listen.host,
    prefix: config.app.healthPrefix,
    log,
    registry: healthRegistry,
  });

  log.info({ health: { host: health.address.address, port: health.address.port } }, HEALTH_MESSAGE);

  return health;
}

// The health server comes first, so an orchestrator sees the process up while the database is waited for. A stop that
// comes meanwhile is seen at the next step: the loop never starts after it.
async function start() {
  try {
    state.health = await openHealthServer();

    if (state.isStopping) {
      return false;
    }

    // Redis only speeds the worker up: it starts without it, and its clients go on connecting by themselves.
    clients.redis.connect();
    clients.cacheRedis.connect();

    // Before the loop: a worker that cannot reach a fit database must not take rows.
    const databaseVersion = await db.verify();

    if (state.isStopping) {
      return false;
    }

    await runInContext(context, () => assertMigrated());

    if (state.isStopping) {
      return false;
    }

    state.worker = startWorker(context);
    state.scheduler = startScheduler(context);

    const { name, version, mode } = config.app;

    log.info({
      app: { name, version, mode },
      database: { version: databaseVersion },
      notification: { channels: listEnabledChannels(config) },
    }, 'Worker started');

    return true;
  } catch (err) {
    log.fatal({ err }, 'Worker failed to start');
    process.exitCode = EXIT_FAILED;

    return false;
  }
}

// Both are told to stop at once, and a stop that fails does not cut short the wait for the other one.
async function stopWork() {
  await settleAll([state.scheduler?.stop(), state.worker?.stop()]);

  return true;
}

const stopTimeoutMs = convertStringToMs(config.worker.stopTimeout);

// The scheduler, the loop and its timers stop before the clients close: an alert they start would hold the close of
// Redis. Past config.worker.stopTimeout the database closes all the same, and its close cuts a statement that hangs on a
// silent server. The health server goes last, so the process looks alive while it finishes what is under way.
const STOP_STEPS = Object.freeze([
  Object.freeze({ name: 'work', run: () => withTimeout(stopWork, stopTimeoutMs, { isUnref: true }) }),
  Object.freeze({ name: 'database', run: () => db.close() }),
  Object.freeze({ name: 'redis', run: () => closeRedisAfterAlerts(clients) }),
  Object.freeze({ name: 'health', run: () => state.health?.close() }),
]);

async function runStopStep(step) {
  try {
    await step.run();
  } catch (err) {
    log.error({ err, stop: { step: step.name } }, 'Worker failed to stop cleanly');
    process.exitCode = EXIT_FAILED;
  }

  return true;
}

// Each step runs, also after one that failed. A start under way ends at its next step first: what it opened by then is
// what closes.
async function stop(reason) {
  if (state.isStopping) {
    return false;
  }

  state.isStopping = true;
  log.info({ reason }, 'Worker is stopping');

  await state.starting;
  await mapSeries(STOP_STEPS, (step) => runStopStep(step));

  return true;
}

handleFatalErrors({
  context,
  shutdown: () => stop(FATAL_REASON),
  timeout: config.app.fatalShutdownTimeout,
});

logAlertChannels(config.alert, log);
state.starting = start();

// After the start, as for the server: until the loop runs nothing is claimed, and a signal ends the process by its
// default action, also while a database that has greeted never answers.
if (await state.starting) {
  SHUTDOWN_SIGNALS.forEach((signal) => {
    process.on(signal, () => stop(signal));
  });
} else if (!state.isStopping) {
  await stop(FAILED_START_REASON);
}
