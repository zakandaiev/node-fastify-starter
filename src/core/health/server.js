import { createEnvelope } from '#core/response/index.js';
import { CACHE_CONTROL } from '#enums/cache-control.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import {
  isFunction,
  isNonEmptyString,
  isNonNegativeInteger,
  isObject,
} from '#utils/type.js';
import { once } from 'node:events';
import http from 'node:http';

export const LIVE_PATH = '/live';

const QUERY_MARK = '?';
const LIVE_METHODS = Object.freeze([HTTP_METHOD.GET, HTTP_METHOD.HEAD]);

const FAILED_MESSAGE = 'The health server failed';

const ALIVE_BODY = JSON.stringify(createEnvelope({ data: { isAlive: true } }));
const NOT_FOUND_BODY = JSON.stringify(createEnvelope({
  code: ERROR_CODE.NOT_FOUND_ERROR,
  message: ERROR_CATALOG[ERROR_CODE.NOT_FOUND_ERROR].message,
}));

function assertOptions(options) {
  const signature = 'startHealthServer({ port, host, prefix, log })';

  if (!isObject(options) || !isNonNegativeInteger(options.port) || !isNonEmptyString(options.host)) {
    throw new TypeError(`${signature} requires a port, 0 for any, and a host`);
  }

  if (!isNonEmptyString(options.prefix) || !isFunction(options.log?.error)) {
    throw new TypeError(`${signature} requires the prefix of the health routes and a logger`);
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

function createHandler(livePath) {
  return function handleRequest(request, response) {
    const [path] = request.url.split(QUERY_MARK);

    return path === livePath && LIVE_METHODS.includes(request.method)
      ? answer(response, HTTP_STATUS.OK, ALIVE_BODY)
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

// The health server of a process without Fastify, such as the worker: it answers whether the process is alive, and asks
// no service. Resolves once it listens, and rejects when it cannot, such as on a port that is taken.
export async function startHealthServer(options) {
  assertOptions(options);

  const server = http.createServer(createHandler(`${options.prefix}${LIVE_PATH}`));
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
