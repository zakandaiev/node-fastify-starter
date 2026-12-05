import { withAccessToken } from '#core/http/access-token.js';
import { fetchUpstream } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  isRefusalByServer,
  ProviderRefusal,
  readProviderAnswer,
} from '#core/notification/providers/failure.js';
import {
  classifyTokenFailure,
  createTokenCaches,
  fetchProviderToken,
  isTokenFailure,
} from '#core/notification/providers/token.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { readSecondsLeft } from '#utils/date.js';
import { toBasicCredentials } from '#utils/header.js';
import { compact } from '#utils/object.js';
import { isNonEmptyString } from '#utils/type.js';

const SERVICE = 'sms-kyivstar';
const SEND_PATH = '/sms';
const TOKEN_GRANT = 'grant_type=client_credentials';
const BEARER_SCHEME = 'Bearer';
const INTERNATIONAL_PREFIX = '+';

// The token call is a service of its own: classify() tells its failures, which never carry the message, by the name.
const TOKEN_SERVICE = 'sms-kyivstar-token';

// The one refusal of the recipient itself: a number the gateway cannot read as one. Any other 422 (a number outside the
// sandbox among them) and every 400, 403 and 413 is the app's.
const INVALID_RECIPIENT_CODE = 1002001;
const INVALID_RECIPIENT_REASON = 'invalid-recipient';

// A message of one segment and one that is of no use later: the gateway refuses a longer text rather than bill two, and
// drops a message its life has passed.
const MAX_SEGMENTS = 1;
const TTL_SECONDS = Object.freeze({ min: 1, max: 86400 });

const ERROR_CODE_KEY = 'errorCode';

// A token and the send, and both again after a 401.
const MAX_CALLS = 4;

// The gateway sends to the numbers of Ukraine alone.
const CALLING_CODES = Object.freeze(['380']);

function fetchToken(settings, config) {
  return fetchProviderToken({
    provider: NOTIFICATION_PROVIDER.KYIVSTAR,
    service: TOKEN_SERVICE,
    url: settings.tokenUrl,
    headers: { [HEADER.AUTHORIZATION]: toBasicCredentials(settings.clientId, settings.clientSecret) },
    body: TOKEN_GRANT,
    secrets: [settings.clientSecret],
    codeKey: ERROR_CODE_KEY,
  }, config);
}

const readTokenCache = createTokenCaches(fetchToken);

function postMessage(token, {
  message,
  recipient,
  settings,
  config,
  expiresAt,
}) {
  return fetchUpstream(`${settings.apiUrl}${SEND_PATH}`, {
    service: SERVICE,
    method: HTTP_METHOD.POST,
    headers: {
      [HEADER.AUTHORIZATION]: `${BEARER_SCHEME} ${token}`,
      [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
    },
    json: compact({
      from: settings.from,
      to: recipient.slice(INTERNATIONAL_PREFIX.length),
      text: message.text,
      maxSegments: MAX_SEGMENTS,
      messageTtlSec: readSecondsLeft(expiresAt, TTL_SECONDS),
    }),
    timeout: config.notification.channelTimeout,
    secrets: [token],
  });
}

// The number goes without its "+": the gateway reads 380XXXXXXXXX.
async function send(message, recipient, { settings, config, expiresAt }) {
  const call = {
    message,
    recipient,
    settings,
    config,
    expiresAt,
  };
  const answer = await withAccessToken(readTokenCache(settings, config), (token) => postMessage(token, call));
  const parsed = readProviderAnswer(answer, { provider: NOTIFICATION_PROVIDER.KYIVSTAR, codeKey: ERROR_CODE_KEY });

  return { providerMessageId: isNonEmptyString(parsed?.msgId) ? parsed.msgId : null };
}

// A 401 here has outlived a fresh token: the credentials need a person.
function classifyRefusal(refusal) {
  if (isRefusalByServer(refusal)) {
    return classifyServerRefusal(refusal);
  }

  return refusal.status === HTTP_STATUS.UNPROCESSABLE_ENTITY && refusal.providerCode === INVALID_RECIPIENT_CODE
    ? { kind: CHANNEL_FAILURE.PERMANENT, reason: INVALID_RECIPIENT_REASON }
    : classifyAppRefusal(refusal);
}

function classify(error) {
  if (isTokenFailure(error, TOKEN_SERVICE)) {
    return classifyTokenFailure(error);
  }

  return error instanceof ProviderRefusal
    ? classifyRefusal(error)
    : classifyWayFailure(error);
}

// No webhook: the gateway posts its reports to one address of the account, set in its portal, unsigned.
export const kyivstarProvider = Object.freeze({
  id: NOTIFICATION_PROVIDER.KYIVSTAR,
  channel: NOTIFICATION_CHANNEL.SMS,
  callingCodes: CALLING_CODES,
  maxCalls: MAX_CALLS,
  send,
  classify,
});
