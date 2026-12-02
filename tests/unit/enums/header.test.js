import { ACCEL_BUFFERING_OFF, CONNECTION_CLOSE, HEADER } from '#enums/header.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// The one name that tells what its header carries rather than how the header is spelled.
const RENAMED = Object.freeze({ REQUEST_ID: 'x-request-id' });

function toHeaderName(name) {
  return name.toLowerCase().replaceAll('_', '-');
}

describe('HEADER', () => {
  test('names a header in lower case, as node:http gives it in request.headers', () => {
    Object.values(HEADER).forEach((header) => assert.equal(header, header.toLowerCase()));
    assert.ok(Object.isFrozen(HEADER));
  });

  test('every name is its header in upper snake case, the id of a request aside', () => {
    Object.entries(HEADER).forEach(([name, header]) => assert.equal(header, RENAMED[name] ?? toHeaderName(name), name));
  });

  test('names the headers a stored file is answered with', () => {
    assert.deepEqual(pick(HEADER, ['CONTENT_DISPOSITION', 'CROSS_ORIGIN_RESOURCE_POLICY', 'X_CONTENT_TYPE_OPTIONS', 'X_ROBOTS_TAG']), {
      CONTENT_DISPOSITION: 'content-disposition',
      CROSS_ORIGIN_RESOURCE_POLICY: 'cross-origin-resource-policy',
      X_CONTENT_TYPE_OPTIONS: 'x-content-type-options',
      X_ROBOTS_TAG: 'x-robots-tag',
    });
  });

  test('names the header of the signature Twilio puts on a request to a webhook', () => {
    assert.equal(HEADER.X_TWILIO_SIGNATURE, 'x-twilio-signature');
  });

  test('names the header of the secret Telegram puts on an update it sends to the webhook of the bot', () => {
    assert.equal(HEADER.X_TELEGRAM_BOT_API_SECRET_TOKEN, 'x-telegram-bot-api-secret-token');
  });

  test('names the id a browser sends back when it opens a stream again, and the header that turns the buffer of nginx off', () => {
    assert.deepEqual(pick(HEADER, ['LAST_EVENT_ID', 'X_ACCEL_BUFFERING']), {
      LAST_EVENT_ID: 'last-event-id',
      X_ACCEL_BUFFERING: 'x-accel-buffering',
    });
    assert.equal(ACCEL_BUFFERING_OFF, 'no');
  });
});

describe('CONNECTION_CLOSE', () => {
  test('is the value of Connection that ends the connection after its answer', () => {
    assert.equal(CONNECTION_CLOSE, 'close');
  });
});
