import { alert } from '#core/alert/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';

// "unknown" is a failure after which the message may have gone (a deadline, a connection cut after the request): no other
// provider repeats it at once. Anything a classifier does not know is "temporary".
export const CHANNEL_FAILURE = Object.freeze({
  PERMANENT: 'permanent',
  REFUSED: 'refused',
  TEMPORARY: 'temporary',
  UNKNOWN: 'unknown',
});

// What node:tls calls a certificate it does not trust or that is not of the host, and TLS spoken to a plain port, which
// nodemailer keeps as originalCode of its ESOCKET or ETLS and fetch() as the code of its cause: the handshake failed
// before a byte of the message went, and the TLS setup of the app needs a person now.
export const TLS_FAILURE_CODES = Object.freeze([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

const KEY_SEPARATOR = ':';

// A refusal of the recipient is a warning: one address is lost, not the channel. A refusal of the app is told at its
// first attempt, not after the last: until somebody fixes the settings, every message of the channel waits.
const FAILURE_ALERTS = Object.freeze({
  [CHANNEL_FAILURE.PERMANENT]: Object.freeze({
    title: 'Notification refused by its recipient',
    key: 'notification-recipient',
    throttleClass: THROTTLE_CLASS.WARNING,
    message: 'The recipient refused the notification: it is cancelled, the same message would be refused again',
  }),
  [CHANNEL_FAILURE.REFUSED]: Object.freeze({
    title: 'Notification channel refused the app',
    key: 'notification-refused',
    throttleClass: THROTTLE_CLASS.FAILURE,
    message: 'The channel refused the app: the notification goes to the next provider or is retried by its backoff, the settings of the channel need a person',
  }),
  // A provider that hangs leaves a code to expire unsent attempt after attempt, which no other alert would tell.
  [CHANNEL_FAILURE.UNKNOWN]: Object.freeze({
    title: 'Notification provider gave no answer',
    key: 'notification-unknown',
    throttleClass: THROTTLE_CLASS.WARNING,
    message: 'The provider gave no answer in time or cut the connection: the notification may have gone, so no other provider sends it now, and it is retried by its backoff',
  }),
});

// A provider that failed while the next one sent the message: nothing is lost, but an outage of the first one would
// otherwise show only once every provider fails.
const FAILOVER_ALERT = Object.freeze({
  title: 'Notification provider failed over',
  key: 'notification-failover',
  throttleClass: THROTTLE_CLASS.WARNING,
  message: 'A provider failed to send the notification and the next one of its channel sent it',
});

// Anybody can subscribe a device its provider refuses, so it is no failure of the app; yet a wrong project or a rotated
// key loses every device at once, which this tells.
const SUBSCRIPTION_ALERT = Object.freeze({
  title: 'Notification subscription refused',
  key: 'notification-subscription',
  throttleClass: THROTTLE_CLASS.WARNING,
  message: 'The provider refused the subscription of a device for good: it is deleted, and the device gets nothing until it subscribes again',
});

// A device that failed while another device of the user took the message misses it: the row is done. An outage of its
// provider would otherwise show only for the users it alone reaches.
const PARTIAL_ALERT = Object.freeze({
  title: 'Notification missed a device',
  key: 'notification-partial',
  throttleClass: THROTTLE_CLASS.WARNING,
  message: 'A device failed to take the notification while another device of the user took it: it is not sent again, so that device misses it',
});

function describeRow(row) {
  return {
    table: OUTBOX_QUEUE.NOTIFICATIONS.table,
    id: row.id,
    type: row.type,
    channel: row.channel,
    attempts: row.attempts,
  };
}

// The key names what the channel made of the error, never the reply of the server, which names the recipient.
async function sendNotice(notice, row, { provider, reason }, error) {
  await alert({
    title: notice.title,
    dedupeKey: [notice.key, row.channel, provider, reason].filter(Boolean).join(KEY_SEPARATOR),
    throttleClass: notice.throttleClass,
    error: {
      message: notice.message,
      ...describeRow(row),
      provider,
      reason,
      cause: error,
    },
  });

  return true;
}

// A routine failure tells nothing new, such as a push none of whose devices exists any more: each was told of, or needed
// no word, as it went.
export function alertChannelFailure(row, failure, error) {
  return Object.hasOwn(FAILURE_ALERTS, failure.kind) && failure.isRoutine !== true
    ? sendNotice(FAILURE_ALERTS[failure.kind], row, failure, error)
    : false;
}

export function alertFailover(row, failure, error) {
  return sendNotice(FAILOVER_ALERT, row, failure, error);
}

export function alertRefusedSubscription(row, failure, error) {
  return sendNotice(SUBSCRIPTION_ALERT, row, failure, error);
}

export function alertMissedDevice(row, failure, error) {
  return sendNotice(PARTIAL_ALERT, row, failure, error);
}
