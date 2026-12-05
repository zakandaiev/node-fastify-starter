import { SCHEMA_FORMAT } from '#enums/schema-format.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('SCHEMA_FORMAT', () => {
  test('names the formats a schema of the app gives a string, each name being its format in upper case with an underscore for the hyphen', () => {
    assert.deepEqual(SCHEMA_FORMAT, {
      DATE: 'date',
      DATE_TIME_UTC: 'date-time-utc',
      EMAIL: 'email',
      PERSON_NAME: 'person-name',
      PHONE: 'phone',
      TIME_ZONE: 'time-zone',
      WEB_PUSH_AUTH: 'web-push-auth',
      WEB_PUSH_KEY: 'web-push-key',
    });
    assert.ok(Object.isFrozen(SCHEMA_FORMAT));
    Object.entries(SCHEMA_FORMAT).forEach(([name, format]) => assert.equal(name, format.replaceAll('-', '_').toUpperCase()));
  });
});
