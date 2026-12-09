import { SCHEMA_LIMITS } from '#config/schema.js';
import { HEADER } from '#enums/header.js';
import { truncate } from '#utils/string.js';
import { isNonEmptyString, isString } from '#utils/type.js';
import {
  isLoopbackAddress,
  isLoopbackHostname,
  isPrivateAddress,
  readHostname,
  toIpAddress,
} from '#utils/validate.js';

const NO_SUFFIX = '';

export const CLIENT_ADDRESS_HEADERS = Object.freeze([
  HEADER.X_FORWARDED_FOR,
  HEADER.FORWARDED,
  HEADER.X_REAL_IP,
  HEADER.CF_CONNECTING_IP,
  HEADER.TRUE_CLIENT_IP,
]);

const HOP_SEPARATOR = ',';
const LOCALHOST_SUFFIX = '.localhost';

// Within the columns of sessions: a longer text would fail the sign-in and every refresh after it.
export function readClient(request) {
  const userAgent = truncate(request.headers[HEADER.USER_AGENT], SCHEMA_LIMITS.userAgentMaxLength, NO_SUFFIX);

  return {
    userAgent: isNonEmptyString(userAgent)
      ? userAgent
      : null,
    ip: toIpAddress(request.ip),
  };
}

// A browser takes a .localhost name to this machine by itself, without DNS (RFC 6761 §6.3).
function isLocalHostname(hostname, appHost) {
  return isLoopbackHostname(hostname)
    || hostname.endsWith(LOCALHOST_SUFFIX)
    || hostname === readHostname(appHost);
}

function hasLoopbackHopsOnly(forwardedFor) {
  return isString(forwardedFor) && forwardedFor.split(HOP_SEPARATOR).every((hop) => isLoopbackAddress(hop.trim()));
}

function hasLocalHopsOnly(headers) {
  const forwardedFor = headers[HEADER.X_FORWARDED_FOR];

  return CLIENT_ADDRESS_HEADERS.every((name) => name === HEADER.X_FORWARDED_FOR || headers[name] === undefined)
    && (forwardedFor === undefined || hasLoopbackHopsOnly(forwardedFor));
}

// A proxy names its client in a header, and an SSR server the visitor it renders for. The network of the proxy is
// private too, so its range alone would let all public traffic in. The socket, not request.ip, which trustProxy takes
// from those headers.
export function isInternalRequest(request) {
  return isPrivateAddress(request.socket?.remoteAddress)
    && CLIENT_ADDRESS_HEADERS.every((name) => request.headers[name] === undefined);
}

// The socket, not request.ip: trustProxy trusts the local network, whose client can write 127.0.0.1 into
// X-Forwarded-For. The raw Host, not request.hostname, which trustProxy takes from X-Forwarded-Host: a page of a name
// its DNS points at 127.0.0.1 sends that name, and so does a client of the network through a dev proxy that keeps it.
export function isLoopbackOnlyRequest(request) {
  const hostname = readHostname(request.headers[HEADER.HOST]);

  return isLoopbackAddress(request.socket.remoteAddress)
    && hostname !== null
    && isLocalHostname(hostname, request.server.config.app.host)
    && hasLocalHopsOnly(request.headers);
}
