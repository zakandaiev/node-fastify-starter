import { MODE } from '#config/env.js';
import { absPath } from '#config/path.js';
import { findSharedDomain, readHostname } from '#utils/validate.js';

// Ports do not part cookies (RFC 6265, section 8.5): a frontend on another port of the host of the API reads its markers
// as they are.
function readMarkerDomain(host, siteHost) {
  const hostname = readHostname(host);
  const siteHostname = readHostname(siteHost);

  return hostname === siteHostname
    ? null
    : findSharedDomain(hostname, siteHostname);
}

export function createAppConfig(env) {
  const siteHost = env.APP_SITE_HOST ?? env.APP_HOST;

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

    siteHost,
    siteUrl: `${env.APP_PROTOCOL}://${siteHost}`,
    markerDomain: readMarkerDomain(env.APP_HOST, siteHost),

    listen: Object.freeze({
      host: '127.0.0.1',
      port: 4173,
    }),

    apiPrefix: '/api',
    healthPrefix: '/health',
    docsPrefix: '/docs',

    publicRoot: absPath.public,

    bodyLimit: 16 * 1024,
    maxParamLength: 100,

    // The whole request, its body included: a file sent over a slow mobile link must fit.
    requestTimeout: '2m',

    compressMinBytes: 1024,

    // utilizationWindow is a whole number of samples, one each sampleInterval.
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

    healthCheckTimeout: '2s',

    // Below fatalShutdownTimeout and the stop grace of the orchestrator.
    closeTimeout: '5s',

    fatalShutdownTimeout: '15s',

    // npm forwards to its child the Ctrl+C the child has already got from the terminal: a second SIGINT or SIGTERM this
    // soon after the first is that echo, and only a later one ends a script at once.
    signalEchoWindow: '0.5s',
  });
}
