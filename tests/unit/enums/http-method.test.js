import { HTTP_METHOD, MUTATING_METHODS } from '#enums/http-method.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('HTTP_METHOD', () => {
  test('names every method in upper case, as Fastify gives it in request.method, and is frozen', () => {
    Object.entries(HTTP_METHOD).forEach(([name, method]) => assert.equal(method, name));
    assert.ok(Object.isFrozen(HTTP_METHOD));
  });
});

describe('MUTATING_METHODS', () => {
  test('lists the methods that write, GET and HEAD aside, and is frozen', () => {
    assert.deepEqual(MUTATING_METHODS, ['POST', 'PUT', 'PATCH', 'DELETE']);
    assert.ok(Object.isFrozen(MUTATING_METHODS));
  });
});
