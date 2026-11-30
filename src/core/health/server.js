import { isHealthPassing } from '#core/health/index.js';
import { createEnvelope } from '#core/response/index.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import {
  isArray,
  isFunction,
  isNonEmptyString,
  isNonNegativeInteger,
  isObject,
} from '#utils/type.js';
import { once } from 'node:events';
import http from 'node:http';

export const LIVE_PATH = '/live';
export const READY_PATH = '/ready';

const PATH_SEPARATOR = '/';
const QUERY_MARK = '?';
const METHODS = Object.freeze([HTTP_METHOD.GET, HTTP_METHOD.HEAD]);

const FAILED_MESSAGE = 'The health server failed';
const CHECKS_FAILED_MESSAGE = 'The health server could not run its checks';

function toErrorBody(code, data) {
  return JSON.stringify(createEnvelope({ code, message: ERROR_CATALOG[code].message, data }));
}

const ALIVE_BODY = JSON.stringify(createEnvelope({ data: { isAlive: true } }));
const NOT_FOUND_BODY = toErrorBody(ERROR_CODE.NOT_FOUND_ERROR);
const SERVER_ERROR_BODY = toErrorBody(ERROR_CODE.SERVER_ERROR);

function isRegistry(registry) {
  return isObject(registry) && isArray(registry.names) && isFunction(registry.runCheck) && isFunction(registry.runAll);
}

function assertOptions(options) {
  const signature = 'startHealthServer({ port, host, prefix, log, registry })';

  if (!isObject(options) || !isNonNegativeInteger(options.port) || !isNonEmptyString(options.host)) {
    throw new TypeError(`${signature} requires a port, 0 for any, and a host`);
  }

  if (!isNonEmptyString(options.prefix) || !isFunction(options.log?.error)) {
    throw new TypeError(`${signature} requires the prefix of the health routes and a logger`);
  }

  if (options.registry !== undefined && !isRegistry(options.registry)) {
    throw new TypeError(`${signature} requires registry, when given, to be the result of createHealthRegistry()`);
  }
}

// Node leaves the body out of the answer to HEAD and keeps its length: the probe learns as much as from GET.
function answer(response, statusCode, body) {
  response.writeHead(statusCode, {
    [HEADER.CONTENT_TYPE]: MEDIA_TYPE.JSON_UTF8,
    [HEADER.CONTENT_LENGTH]: Buffer.byteLength(body),
    [HEADER.CACHE_CONTROL]: CACHE_CONTROL.NO_STORE,
  });
  response.end(body);

  return true;
}

// The envelopes of the routes of the app, without the id of a request: this server gives none.
function answerResult(response, result) {
  return isHealthPassing(result)
    ? answer(response, HTTP_STATUS.OK, JSON.stringify(createEnvelope({ data: result })))
    : answer(response, HTTP_STATUS.SERVICE_UNAVAILABLE, toErrorBody(ERROR_CODE.SERVICE_UNAVAILABLE_ERROR, result));
}

// A rejection that nobody holds would end the worker: what a check fails with is in its result, and this catches a bug.
async function answerChecks(response, readResult, log) {
  try {
    return answerResult(response, await readResult());
  } catch (err) {
    log.error({ err }, CHECKS_FAILED_MESSAGE);

    return answer(response, HTTP_STATUS.INTERNAL_SERVER_ERROR, SERVER_ERROR_BODY);
  }
}

function listRoutes({ prefix, registry, log }) {
  const live = [`${prefix}${LIVE_PATH}`, (response) => answer(response, HTTP_STATUS.OK, ALIVE_BODY)];

  if (!registry) {
    return new Map([live]);
  }

  return new Map([
    live,
    [`${prefix}${READY_PATH}`, (response) => answerChecks(response, () => registry.runAll(), log)],
    ...registry.names.map((name) => [`${prefix}${PATH_SEPARATOR}${name}`, (response) => answerChecks(response, () => registry.runCheck(name), log)]),
  ]);
}

function createHandler(routes) {
  return function handleRequest(request, response) {
    const [path] = request.url.split(QUERY_MARK);
    const route = METHODS.includes(request.method)
      ? routes.get(path)
      : undefined;

    return route
      ? route(response)
      : answer(response, HTTP_STATUS.NOT_FOUND, NOT_FOUND_BODY);
  };
}

// Busy connections go too: one whose request never ends would hold the close until the timeouts of Node.
function close(server, state) {
  state.closing ??= new Promise((resolve) => {
    server.close(() => resolve(true));
    server.closeAllConnections();
  });

  return state.closing;
}

// The health server of a process without Fastify, such as the worker. Without a registry it answers only whether the
// process is alive; with one it also answers /ready and a route for each check, as the app does. Resolves once it
// listens, and rejects when it cannot, such as on a port that is taken.
export async function startHealthServer(options) {
  assertOptions(options);

  const server = http.createServer(createHandler(listRoutes(options)));
  const state = { closing: null };

  server.listen(options.port, options.host);
  await once(server, 'listening');

  // An error of a server that listens has no one to reject: unheard, it would end the process.
  server.on('error', (err) => options.log.error({ err }, FAILED_MESSAGE));

  return Object.freeze({
    address: server.address(),
    close: () => close(server, state),
  });
}
