import { assertPushSend } from '#core/notification/providers/push.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { addToDate, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SIGNATURE = 'pushProvider.send(message, recipient, { notificationId, notificationType, expiresAt })';
const ARGUMENTS_REFUSAL = 'assertPushSend(signature, tokenName, recipient, context) requires the signature of the caller and the name of the token of a subscription';

const RECIPIENT = Object.freeze({ token: 'https://fcm.googleapis.com/fcm/send/device' });
const CONTEXT = Object.freeze({
  notificationId: uuidv7(),
  notificationType: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  expiresAt: addToDate(nowUtc(), '1d').toISOString(),
});

function refusalOf(tokenName) {
  return `${SIGNATURE} requires a subscription with its ${tokenName}, the id and the type of the notification, and the end of the push`;
}

describe('assertPushSend', () => {
  test('takes a subscription with its token, the UUID and the type of the notification, and the end of the push as an ISO text or a Date', () => {
    assert.equal(assertPushSend(SIGNATURE, 'endpoint', RECIPIENT, CONTEXT), true);
    assert.equal(assertPushSend(SIGNATURE, 'endpoint', RECIPIENT, { ...CONTEXT, expiresAt: nowUtc() }), true);
  });

  test('refuses a push without any of them under the signature of the caller, naming the token as the caller does', () => {
    const calls = [
      [{ token: '' }, CONTEXT],
      [{}, CONTEXT],
      [null, CONTEXT],
      [RECIPIENT, { ...CONTEXT, notificationId: 'not-a-uuid' }],
      [RECIPIENT, { ...CONTEXT, notificationId: null }],
      [RECIPIENT, { ...CONTEXT, notificationType: '' }],
      [RECIPIENT, { ...CONTEXT, expiresAt: 'tomorrow' }],
      [RECIPIENT, { ...CONTEXT, expiresAt: null }],
      [RECIPIENT, undefined],
    ];

    calls.forEach(([recipient, context], index) => {
      assert.throws(() => assertPushSend(SIGNATURE, 'endpoint', recipient, context), { name: 'TypeError', message: refusalOf('endpoint') }, String(index));
    });
    assert.throws(() => assertPushSend(SIGNATURE, 'token', null, CONTEXT), { name: 'TypeError', message: refusalOf('token') });
  });

  test('throws without the signature of the caller and the name of the token', () => {
    [[undefined, 'endpoint'], [SIGNATURE, undefined], [null, null]].forEach(([signature, tokenName], index) => {
      assert.throws(() => assertPushSend(signature, tokenName, RECIPIENT, CONTEXT), { name: 'TypeError', message: ARGUMENTS_REFUSAL }, String(index));
    });
  });
});
