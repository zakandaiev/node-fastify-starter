import { createAccessTokenCache, withAccessToken } from '#core/http/access-token.js';
import { fetchUpstream, findUpstreamError, isSuccessStatus } from '#core/http/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import {
  classifyAppRefusal,
  classifyServerRefusal,
  classifyWayFailure,
  isRefusalByServer,
  PROVIDER_FAILURE_REASON,
  ProviderRefusal,
  readProviderAnswer,
  readProviderCode,
} from '#core/notification/providers/failure.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { convertStringToMs, readSecondsLeft } from '#utils/date.js';
import { toBasicCredentials } from '#utils/header.js';
import { compact } from '#utils/object.js';
import {
  isNonEmptyString,
  isNumber,
  parseJsonObject,
  toNumber,
} from '#utils/type.js';

const SERVICE = 'sms-kyivstar';
const SEND_PATH = '/sms';
const TOKEN_GRANT = 'grant_type=client_credentials';
const BEARER_SCHEME = 'Bearer';
const INTERNATIONAL_PREFIX = '+';
const SECONDS_UNIT = 's';

// The token call is a service of its own: classify() tells its failures, which never carry the message, by the name.
const TOKEN_SERVICE = 'sms-kyivstar-token';

// The grant itself refused: the credentials need a person.
const CREDENTIALS_REFUSED_STATUSES = Object.freeze([HTTP_STATUS.BAD_REQUEST, HTTP_STATUS.UNAUTHORIZED]);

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

// One token for each set of settings: a process that sends for one gateway account keeps one token of it.
const tokenCaches = new WeakMap();

// expires_in is only RECOMMENDED by RFC 6749 §5.1.
function readTokenLifeMs(expiresIn, config) {
  const seconds = toNumber(expiresIn);

  return isNumber(seconds) && seconds > 0
    ? convertStringToMs(`${seconds}${SECONDS_UNIT}`)
    : convertStringToMs(config.notification.defaultTokenLife);
}

async function fetchToken(settings, config) {
  const answer = await fetchUpstream(settings.tokenUrl, {
    service: TOKEN_SERVICE,
    method: HTTP_METHOD.POST,
    headers: {
      [HEADER.AUTHORIZATION]: toBasicCredentials(settings.clientId, settings.clientSecret),
      [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED,
      [HEADER.ACCEPT]: MEDIA_TYPE.JSON,
    },
    body: TOKEN_GRANT,
    timeout: config.notification.channelTimeout,
    secrets: [settings.clientSecret],
  });
  const parsed = parseJsonObject(answer.text);

  if (!isSuccessStatus(answer.status) || !isNonEmptyString(parsed?.access_token)) {
    throw new ProviderRefusal({
      provider: NOTIFICATION_PROVIDER.KYIVSTAR,
      status: answer.status,
      providerCode: readProviderCode(parsed, ERROR_CODE_KEY),
      isTokenCall: true,
    });
  }

  return { token: parsed.access_token, expiresInMs: readTokenLifeMs(parsed.expires_in, config) };
}

function readTokenCache(settings, config) {
  if (!tokenCaches.has(settings)) {
    const refreshMarginMs = convertStringToMs(config.notification.tokenRefreshMargin);

    tokenCaches.set(settings, createAccessTokenCache(() => fetchToken(settings, config), { refreshMarginMs }));
  }

  return tokenCaches.get(settings);
}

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

function isTokenFailure(error) {
  return error instanceof ProviderRefusal
    ? error.isTokenCall
    : findUpstreamError(error)?.service === TOKEN_SERVICE;
}

// A token call carries no message: past a refused grant, whatever became of it, even a deadline, the next provider may
// send the message at once.
function classifyTokenFailure(error) {
  if (error instanceof ProviderRefusal) {
    return CREDENTIALS_REFUSED_STATUSES.includes(error.status)
      ? { kind: CHANNEL_FAILURE.REFUSED, reason: PROVIDER_FAILURE_REASON.AUTH }
      : classifyServerRefusal(error);
  }

  const failure = classifyWayFailure(error);

  return failure.kind === CHANNEL_FAILURE.UNKNOWN
    ? { kind: CHANNEL_FAILURE.TEMPORARY, reason: failure.reason }
    : failure;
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
  if (isTokenFailure(error)) {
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
