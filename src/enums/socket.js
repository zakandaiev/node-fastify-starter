export const SOCKET_CLOSE_CODE = Object.freeze({
  GOING_AWAY: 1001,
  UNSUPPORTED_DATA: 1003,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  INTERNAL_ERROR: 1011,

  // RFC 6455 leaves 4000-4999 to the application: the 401 of HTTP.
  UNAUTHORIZED: 4401,
});

export const SOCKET_FRAME_TYPE = Object.freeze({
  ERROR: 'error',
});
