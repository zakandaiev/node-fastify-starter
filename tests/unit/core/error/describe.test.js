import { createOverloadError, DbError } from '#core/db/error.js';
import { describeError } from '#core/error/describe.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseArgs } from 'node:util';

function catchArgError(args) {
  try {
    return parseArgs({ args, options: { name: { type: 'string' } } });
  } catch (error) {
    return error;
  }
}

describe('describeError', () => {
  test('gives the words of the database, also behind the 503 a request would be answered with', () => {
    assert.equal(describeError(new DbError('connect ECONNREFUSED 127.0.0.1:3307', { code: 'ECONNREFUSED' })), 'connect ECONNREFUSED 127.0.0.1:3307');
    assert.equal(describeError(createOverloadError()), 'The queue of the database pool is full');
  });

  test('gives an error of the arguments by its first line, the hints Node writes after it left out', () => {
    const error = catchArgError(['--name', '--other']);

    assert.match(error.message, /\n/);
    assert.equal(describeError(error), "Option '--name' argument is ambiguous.");
    assert.equal(describeError(catchArgError(['--force'])), "Unknown option '--force'");
  });

  test('gives any other error whole, in one line: each line break with the spaces around it is one space', () => {
    const quoted = new DbError("You have an error in your SQL syntax near 'SELEC\n  id\n' at line 2");
    const listed = new Error('Invalid environment variables:\n  - APP_HOST is required\n  - APP_PORT must be a number\n');

    assert.equal(describeError(quoted), "You have an error in your SQL syntax near 'SELEC id ' at line 2");
    assert.equal(describeError(listed), 'Invalid environment variables: - APP_HOST is required - APP_PORT must be a number');
  });

  test('gives a thrown value that is not an error by its text, and one with no text that can be read as unreadable', () => {
    const throwingMessage = {
      get message() {
        throw new Error('A getter that throws');
      },
    };

    assert.equal(describeError('a plain text'), 'a plain text');
    assert.equal(describeError(42), '42');
    assert.equal(describeError(null), 'null');
    assert.equal(describeError(undefined), 'undefined');
    assert.equal(describeError(throwingMessage), 'unreadable');
    assert.equal(describeError(Object.create(null)), 'unreadable');
  });
});
