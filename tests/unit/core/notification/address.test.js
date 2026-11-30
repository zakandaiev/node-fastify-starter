import { readRowAddress, SECRET_FIELD, withRowAddress } from '#core/notification/address.js';
import { freezeDeep } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ADDRESS = 'anna@example.com';
const CODE = '048213';

// The field core/outbox erases at the final status of a row: an address kept anywhere else would stay for months.
const OUTBOX_SECRET_FIELD = 'secret';

describe('withRowAddress()', () => {
  test('puts the address in the secret of the payload, the field the final status of a row erases', () => {
    assert.equal(SECRET_FIELD, OUTBOX_SECRET_FIELD);
    assert.deepEqual(withRowAddress({ ttlMinutes: 10 }, ADDRESS), { ttlMinutes: 10, secret: { recipient: ADDRESS } });
    assert.deepEqual(withRowAddress({ secret: null }, ADDRESS), { secret: { recipient: ADDRESS } });
  });

  test('keeps the rest of the secret and of the payload, and changes neither of those it is given', () => {
    const payload = freezeDeep({ secret: { code: CODE }, ttlMinutes: 10 });

    assert.deepEqual(withRowAddress(payload, ADDRESS), { secret: { code: CODE, recipient: ADDRESS }, ttlMinutes: 10 });
    assert.deepEqual(payload, { secret: { code: CODE }, ttlMinutes: 10 });
  });

  test('refuses a secret that is no plain object, which the address could not join', () => {
    [CODE, [CODE], 42, true].forEach((secret) => {
      assert.throws(() => withRowAddress({ secret }, ADDRESS), TypeError, JSON.stringify(secret));
    });
  });
});

describe('readRowAddress()', () => {
  test('reads the address withRowAddress() put in a payload', () => {
    assert.equal(readRowAddress(withRowAddress({ secret: { code: CODE } }, ADDRESS)), ADDRESS);
  });

  test('gives null for a payload without one: a row of the confirmed contact, or one whose secret its final status erased', () => {
    [{}, { secret: {} }, { secret: null }, { secret: { code: CODE } }, { ttlMinutes: 10 }, null, undefined].forEach((payload) => {
      assert.equal(readRowAddress(payload), null, JSON.stringify(payload));
    });
  });
});
