import { getContext } from '#core/context/index.js';
import {
  assertServiceOptions,
  createUpstreamFailure,
  createWayFailure,
  findUpstreamError,
  isSuccessStatus,
  logUpstreamCall,
  logUpstreamFailure,
  maskUrl,
  parseUpstreamUrl,
  readHeaders,
  readTimeout,
  UpstreamError,
} from '#core/http/index.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { createByteCollector } from '#utils/bytes.js';
import { toMimeEssence } from '#utils/mime.js';
import {
  isArray,
  isNonEmptyArray,
  isNonEmptyString,
  isNonNegativeInteger,
  isObject,
  isPositiveInteger,
  toNumber,
} from '#utils/type.js';
import {
  ipInCidr,
  isAllowedHost,
  isCidr,
  isPrivateAddress,
  toHostAddress,
} from '#utils/validate.js';
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isUint8Array } from 'node:util/types';

const SIGNATURE = 'fetchExternal(url, { service, method, headers, body, allowedHosts, allowedTypes, maxBytes, timeout, maxRedirects })';

const METHODS = Object.freeze([HTTP_METHOD.GET, HTTP_METHOD.POST]);
const NO_BODY = Buffer.alloc(0);

const HTTPS_PROTOCOL = 'https:';
const IDENTITY_ENCODING = 'identity';
const ACCEPT_SEPARATOR = ', ';
const CLOSED_MESSAGE = 'The connection closed without an answer';
const CLOSED_CODE = 'ECONNRESET';

const REDIRECT_STATUSES = Object.freeze([
  HTTP_STATUS.MOVED_PERMANENTLY,
  HTTP_STATUS.FOUND,
  HTTP_STATUS.SEE_OTHER,
  HTTP_STATUS.TEMPORARY_REDIRECT,
  HTTP_STATUS.PERMANENT_REDIRECT,
]);

function readHosts(allowedHosts) {
  if (!isNonEmptyArray(allowedHosts) || !allowedHosts.every((host) => isNonEmptyString(host))) {
    throw new TypeError(`${SIGNATURE} requires allowedHosts: the hosts the address may name, each with its subdomains`);
  }

  return allowedHosts.map((host) => host.toLowerCase());
}

function readTypes(allowedTypes) {
  if (!isNonEmptyArray(allowedTypes) || !allowedTypes.every((type) => isNonEmptyString(type) && toMimeEssence(type) === type)) {
    throw new TypeError(`${SIGNATURE} requires allowedTypes: media types in lower case and without parameters, such as "image/png"`);
  }

  return allowedTypes;
}

function readNetworks(networks) {
  if (!isArray(networks) || !networks.every((network) => isCidr(network))) {
    throw new TypeError('config.http.external.allowedPrivateNetworks must be a list of CIDR blocks');
  }

  return networks;
}

function readMethod(method = HTTP_METHOD.GET) {
  if (!METHODS.includes(method)) {
    throw new TypeError(`${SIGNATURE} requires method GET or POST`);
  }

  return method;
}

function readGetOptions(options, external) {
  if (options.body !== undefined && options.body !== null) {
    throw new TypeError(`${SIGNATURE} sends a body with POST alone`);
  }

  const maxBytes = options.maxBytes ?? external.maxBytes;
  const maxRedirects = options.maxRedirects ?? external.maxRedirects;

  if (!isPositiveInteger(maxBytes) || !isNonNegativeInteger(maxRedirects)) {
    throw new TypeError(`${SIGNATURE} requires maxBytes above zero and maxRedirects not below zero`);
  }

  const allowedTypes = readTypes(options.allowedTypes);
  const headers = readHeaders(options, {
    [HEADER.ACCEPT]: allowedTypes.join(ACCEPT_SEPARATOR),
    [HEADER.ACCEPT_ENCODING]: IDENTITY_ENCODING,
  }, SIGNATURE);

  return {
    headers,
    allowedTypes,
    maxBytes,
    maxRedirects,
  };
}

// The body goes whole with its length: a server that takes no chunks, as WNS, refuses it otherwise. Of the answer the
// status alone is read, and no redirect is followed, which would send the body to another address.
function readPostOptions(options) {
  if (options.allowedTypes !== undefined || options.maxBytes !== undefined || (options.maxRedirects ?? 0) !== 0) {
    throw new TypeError(`${SIGNATURE} reads no answer of a POST and follows no redirect of it: allowedTypes and maxBytes are options of GET, and maxRedirects is 0`);
  }

  const body = options.body ?? NO_BODY;

  if (!isUint8Array(body)) {
    throw new TypeError(`${SIGNATURE} requires body, what a POST sends, to be a Buffer`);
  }

  return {
    headers: { ...readHeaders(options, {}, SIGNATURE), [HEADER.CONTENT_LENGTH]: String(body.length) },
    body,
    maxRedirects: 0,
  };
}

function readOptions(url, options) {
  assertServiceOptions(options, SIGNATURE);

  const { external } = getContext().config.http;
  const method = readMethod(options.method);
  const methodOptions = method === HTTP_METHOD.POST
    ? readPostOptions(options)
    : readGetOptions(options, external);

  // The path and the subdomains of an address that came from outside may name its user: the log gets the site only.
  return {
    service: options.service,
    method,
    loggedUrl: maskUrl(url, { isAddressSecret: true }),
    allowedHosts: readHosts(options.allowedHosts),
    allowedNetworks: readNetworks(external.allowedPrivateNetworks),
    timeoutMs: readTimeout(options.timeout, external.timeout, SIGNATURE),
    ...methodOptions,
  };
}

function isAllowedAddress(address, allowedNetworks) {
  return !isPrivateAddress(address) || allowedNetworks.some((network) => ipInCidr(address, network));
}

function refuse(reason, extra) {
  return new UpstreamError(reason, extra);
}

// The address the connection goes to is the one checked here: a name that resolves to a public address for the check
// and to a private one for the connection (DNS rebinding) never gets the second answer.
function createLookup(allowedNetworks) {
  function lookupAllowed(hostname, options, callback) {
    const lookupOptions = isObject(options)
      ? options
      : { family: options };

    dnsLookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) {
        callback(error);

        return false;
      }

      if (!addresses.length || addresses.some(({ address }) => !isAllowedAddress(address, allowedNetworks))) {
        callback(refuse(UPSTREAM_FAILURE.REFUSED_ADDRESS));

        return false;
      }

      if (lookupOptions.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }

      return true;
    });
  }

  return lookupAllowed;
}

// Every hop is checked as the first one: a redirect may lead anywhere.
function checkHop(url, options) {
  const target = parseUpstreamUrl(url);

  if (!target) {
    throw refuse(UPSTREAM_FAILURE.INVALID_URL);
  }

  const hostname = toHostAddress(target.hostname);

  if (!isAllowedHost(hostname, options.allowedHosts)) {
    throw refuse(UPSTREAM_FAILURE.REFUSED_HOST);
  }

  // A literal address is connected to without a lookup.
  if (isIP(hostname) && !isAllowedAddress(hostname, options.allowedNetworks)) {
    throw refuse(UPSTREAM_FAILURE.REFUSED_ADDRESS);
  }

  return target;
}

// No agent of the pool: a connection opened earlier by other code would be reused without this lookup. An answer
// of 101 with an upgrade nobody listens for emits neither "response" nor "error", only "close".
function requestHop(target, options, signal) {
  const transport = target.protocol === HTTPS_PROTOCOL
    ? https
    : http;

  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method: options.method,
      headers: options.headers,
      agent: false,
      lookup: createLookup(options.allowedNetworks),
      signal,
    }, resolve);

    request.once('error', reject);
    request.once('close', () => reject(Object.assign(new Error(CLOSED_MESSAGE), { code: CLOSED_CODE })));
    request.end(options.body);
  });
}

// The ceiling holds while the body streams: a length the server declares may be absent or false.
async function readBody(response, { maxBytes, status }, signal) {
  const collector = createByteCollector(maxBytes);

  await pipeline(response, new Writable({
    write(chunk, encoding, callback) {
      callback(collector.add(chunk)
        ? null
        : refuse(UPSTREAM_FAILURE.TOO_LARGE, { status }));
    },
  }), { signal });

  return collector.read();
}

function readLocation(response, target) {
  const location = response.headers[HEADER.LOCATION];

  return isNonEmptyString(location) && URL.canParse(location, target)
    ? new URL(location, target).href
    : null;
}

// What came over TLS goes on over TLS: a hop over plain http would let anyone on the way swap the bytes.
function isDowngrade(target, location) {
  return target.protocol === HTTPS_PROTOCOL && new URL(location).protocol !== HTTPS_PROTOCOL;
}

async function readResponse(response, options, signal) {
  const status = response.statusCode;

  if (!isSuccessStatus(status)) {
    response.destroy();
    throw refuse(UPSTREAM_FAILURE.STATUS, { status });
  }

  if (options.method === HTTP_METHOD.POST) {
    response.destroy();

    return { status };
  }

  const contentType = toMimeEssence(response.headers[HEADER.CONTENT_TYPE]);
  const declaredLength = toNumber(response.headers[HEADER.CONTENT_LENGTH]);

  if (!options.allowedTypes.includes(contentType)) {
    response.destroy();
    throw refuse(UPSTREAM_FAILURE.REFUSED_TYPE, { status });
  }

  if (declaredLength !== null && declaredLength > options.maxBytes) {
    response.destroy();
    throw refuse(UPSTREAM_FAILURE.TOO_LARGE, { status });
  }

  return {
    status,
    contentType,
    bytes: await readBody(response, { maxBytes: options.maxBytes, status }, signal),
  };
}

async function fetchHop(url, options, signal, redirectCount) {
  const target = checkHop(url, options);
  const response = await requestHop(target, options, signal);

  if (!REDIRECT_STATUSES.includes(response.statusCode)) {
    return { ...await readResponse(response, options, signal), url: target.href, redirectCount };
  }

  const location = readLocation(response, target);

  response.destroy();

  if (redirectCount >= options.maxRedirects) {
    throw refuse(UPSTREAM_FAILURE.TOO_MANY_REDIRECTS, { status: response.statusCode });
  }

  if (!location || isDowngrade(target, location)) {
    throw refuse(UPSTREAM_FAILURE.INVALID_URL, { status: response.statusCode });
  }

  return fetchHop(location, options, signal, redirectCount + 1);
}

function toFailure(error, options, signal, durationMs) {
  const upstreamError = findUpstreamError(error);

  return upstreamError
    ? createUpstreamFailure(options, upstreamError.reason, { status: upstreamError.status, durationMs })
    : createWayFailure(options, error, signal, durationMs);
}

// For an address that came from outside, such as the avatar of a provider or the endpoint of a browser: the host must be
// on the allow-list and resolve to public addresses only, at every hop of the redirects a GET follows by hand; the answer
// to a GET must be of allowedTypes and is read up to maxBytes, that to a POST is its status. One deadline covers it all.
export async function fetchExternal(url, options = {}) {
  const fetchOptions = readOptions(url, options);
  const signal = AbortSignal.timeout(fetchOptions.timeoutMs);
  const startedAt = performance.now();

  try {
    const { redirectCount, ...answer } = await fetchHop(url, fetchOptions, signal, 0);

    logUpstreamCall(fetchOptions, {
      status: answer.status,
      durationMs: Math.round(performance.now() - startedAt),
      redirectCount,
      byteLength: answer.bytes?.length,
    });

    return answer;
  } catch (error) {
    const failure = toFailure(error, fetchOptions, signal, Math.round(performance.now() - startedAt));

    logUpstreamFailure(fetchOptions, failure);

    throw failure;
  }
}
