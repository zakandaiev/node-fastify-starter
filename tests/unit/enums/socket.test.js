import { SOCKET_CLOSE_CODE, SOCKET_FRAME_TYPE } from '#enums/socket.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// A close frame carries a code of the protocol up to 1014 but 1004, 1005 and 1006, which ws refuses to send, or one of
// the 4000s RFC 6455 leaves to the application.
const PROTOCOL_CODES = Object.freeze({ min: 1000, max: 1014 });
const UNSENT_CODES = Object.freeze([1004, 1005, 1006]);
const APPLICATION_CODES = Object.freeze({ min: 4000, max: 4999 });

function isInRange(code, { min, max }) {
  return Number.isInteger(code) && code >= min && code <= max;
}

describe('SOCKET_CLOSE_CODE', () => {
  test('names the codes a socket is closed with, and is frozen', () => {
    assert.deepEqual(SOCKET_CLOSE_CODE, {
      GOING_AWAY: 1001,
      UNSUPPORTED_DATA: 1003,
      POLICY_VIOLATION: 1008,
      MESSAGE_TOO_BIG: 1009,
      INTERNAL_ERROR: 1011,
      UNAUTHORIZED: 4401,
    });
    assert.ok(Object.isFrozen(SOCKET_CLOSE_CODE));
  });

  test('gives each code once, one a close frame may carry: of the protocol, or left to the application', () => {
    const codes = Object.values(SOCKET_CLOSE_CODE);

    assert.equal(new Set(codes).size, codes.length);
    codes.forEach((code) => {
      const isProtocolCode = isInRange(code, PROTOCOL_CODES) && !UNSENT_CODES.includes(code);

      assert.ok(isProtocolCode || isInRange(code, APPLICATION_CODES), String(code));
    });
  });
});

describe('SOCKET_FRAME_TYPE', () => {
  test('names the types of the frames of the kit, each name being its value in upper case, and is frozen', () => {
    assert.deepEqual(SOCKET_FRAME_TYPE, { ERROR: 'error' });
    assert.ok(Object.isFrozen(SOCKET_FRAME_TYPE));
    Object.entries(SOCKET_FRAME_TYPE).forEach(([name, type]) => assert.equal(name, type.toUpperCase()));
  });
});
