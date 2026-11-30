import { CONTACT_TYPE } from '#enums/contact-type.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONTACT_TYPE_COLUMN_LENGTH = 16;

describe('CONTACT_TYPE', () => {
  test('names the contacts a code confirms, an email alone, each name being its value in upper case', () => {
    assert.deepEqual(CONTACT_TYPE, { EMAIL: 'email' });
    assert.ok(Object.isFrozen(CONTACT_TYPE));
    Object.entries(CONTACT_TYPE).forEach(([name, type]) => assert.equal(name, type.toUpperCase()));
  });

  test('gives every type a value that verification_codes.contact_type holds: the column has no check, the enum is the set', () => {
    Object.values(CONTACT_TYPE).forEach((type) => assert.ok(type.length <= CONTACT_TYPE_COLUMN_LENGTH, type));
  });
});

describe('DELIVERY_STATE', () => {
  test('names what a user is told of the email of a code: on its way, taken by the mail server, or refused for good, each name being its value in upper case', () => {
    assert.deepEqual(DELIVERY_STATE, { PENDING: 'pending', SENT: 'sent', UNDELIVERABLE: 'undeliverable' });
    assert.ok(Object.isFrozen(DELIVERY_STATE));
    Object.entries(DELIVERY_STATE).forEach(([name, state]) => assert.equal(name, state.toUpperCase()));
  });
});
