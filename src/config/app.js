import { MODE } from '#config/env.js';
import { absPath } from '#config/path.js';

export function createAppConfig(env) {
  return Object.freeze({
    mode: env.APP_MODE,
    isDev: env.APP_MODE === MODE.DEV,

    name: env.APP_NAME,
    nameFormatted: env.APP_NAME_FORMATTED,
    version: env.APP_VERSION,
    author: env.APP_AUTHOR,
    repository: env.APP_REPOSITORY,
    description: env.APP_DESCRIPTION,

    protocol: env.APP_PROTOCOL,
    host: env.APP_HOST,
    url: `${env.APP_PROTOCOL}://${env.APP_HOST}`,

    listen: Object.freeze({
      host: '127.0.0.1',
      port: 4173,
    }),

    apiPrefix: '/api',
    healthPrefix: '/health',
    docsPrefix: '/docs',

    // Served at "/" in dev mode only: in production the frontend or a proxy in front of the app serves its files.
    publicRoot: absPath.public,

    bodyLimit: 16 * 1024,
    maxParamLength: 100,

    // The whole request, its body included: one that never arrives must not hold its connection for ever, and a file
    // sent over a slow mobile link fits.
    requestTimeout: '2m',

    // A smaller answer goes as it is: compressing it costs more than it saves.
    compressMinBytes: 1024,

    // A process this busy answers 503 to every request but /health/live and the OPTIONS that CORS answers before: its
    // event loop lags behind by more than maxEventLoopDelay on average, or was busy for more than maxEventLoopUtilization
    // of the last utilizationWindow, a whole number of samples.
    pressure: Object.freeze({
      maxEventLoopDelay: '1s',
      maxEventLoopUtilization: 0.8,
      utilizationWindow: '10s',
      sampleInterval: '1s',
    }),

    validation: Object.freeze({
      maxErrors: 20,
      maxValueLength: 256,
      maxListLength: 20,
    }),

    unavailableRetryAfter: '1m',

    // A check of /health that has not answered by then is a timeout; the probes that come meanwhile share its run.
    healthCheckTimeout: '2s',

    // A close waits this long for the requests under way, and for the handlers whose client has left, before it cuts
    // their connections: below fatalShutdownTimeout and the stop grace of the orchestrator.
    closeTimeout: '5s',

    // A process that failed is shut down gracefully, and exits anyway once this has passed: a close that hangs
    // on a dead service must not keep a broken process up.
    fatalShutdownTimeout: '15s',

    // A script stops gracefully on its first SIGINT or SIGTERM, and a second one this soon after it is its echo: npm
    // forwards to its child the Ctrl+C the child has already got from the terminal. A later one ends the script at once.
    signalEchoWindow: '0.5s',
  });
}
