import { getContext } from '#core/context/index.js';
import {
  fetchUpstream,
  isSuccessStatus,
  maskUrl,
  toUpstreamAppError,
  UpstreamError,
} from '#core/http/index.js';
import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { CAPTCHA_REFUSAL } from '#enums/captcha-refusal.js';
import { HEADER } from '#enums/header.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { compact } from '#utils/object.js';
import { truncate } from '#utils/string.js';
import {
  isArray,
  isNonEmptyArray,
  isNonEmptyString,
  isNumberInRange,
  isString,
  parseJsonObject,
} from '#utils/type.js';
import { isHostname, isSecureWebUrl } from '#utils/validate.js';

const SERVICE = 'recaptcha';

const ACTIONS = Object.freeze(Object.values(CAPTCHA_ACTION));

// What siteverify refuses the token itself with: any other code is a fault of the secret or of the request, which a new
// token does not mend.
const EXPIRED_CODE = 'timeout-or-duplicate';
const CLIENT_CODES = Object.freeze(['invalid-input-response', EXPIRED_CODE]);
const ERROR_CODES_FIELD = 'error-codes';

// Printable ASCII without a space: Node gives a header sent twice as its values joined with ", ".
const TOKEN_REGEXP = /^[\x21-\x7e]+$/;

// A code is Google's text, and past the free quota a sentence.
const CODE_REGEXP = /^[\x20-\x7e]+$/;
const CODE_SEPARATOR = ', ';

// An action the answer names goes into the log only in the alphabet Google takes for one. Google sets no length: a
// longer one stays out.
const ANSWERED_ACTION_REGEXP = /^[A-Za-z0-9_/]+$/;
const ANSWERED_ACTION_MAX_LENGTH = 100;

const MIN_SCORE = 0;
const MAX_SCORE = 1;

// What an UpstreamError of siteverify names as the check its answer failed.
const CHECK = Object.freeze({
  JSON: 'json',
  SUCCESS: 'success',
  ERROR_CODES: 'error-codes',
  SCORE: 'score',
});

const VERIFY_SIGNATURE = 'verifyCaptcha(token, { action })';

// The secret travels in the body of every check: over TLS only.
export function assertCaptchaConfig(captchaConfig) {
  const { secret, verifyUrl, lowScore } = captchaConfig ?? {};

  if (secret !== null && !isNonEmptyString(secret)) {
    throw new TypeError('config.captcha requires secret to be a non-empty string, or null with the checks off');
  }

  if (!isSecureWebUrl(verifyUrl)) {
    throw new TypeError('config.captcha requires verifyUrl to be an https URL without credentials, http only on a loopback host');
  }

  if (!isNumberInRange(lowScore, MIN_SCORE, MAX_SCORE)) {
    throw new TypeError('config.captcha requires lowScore to be a number from 0 to 1');
  }

  return true;
}

// The frontend passes the same action to Google: a route that named one off the list would refuse every request.
export function assertCaptchaAction(action, name = 'security.captcha') {
  if (!ACTIONS.includes(action)) {
    throw new TypeError(`${name} requires an action of src/enums/captcha-action.js: ${ACTIONS.join(', ')}`);
  }

  return true;
}

function refuse(reason, details = {}) {
  return { isPassed: false, reason, ...compact(details) };
}

function findTokenRefusal(token) {
  if (!isNonEmptyString(token)) {
    return CAPTCHA_REFUSAL.MISSING_TOKEN;
  }

  return TOKEN_REGEXP.test(token)
    ? null
    : CAPTCHA_REFUSAL.MALFORMED_TOKEN;
}

function readErrorCodes(answer) {
  return [answer[ERROR_CODES_FIELD]].flat().filter((code) => isString(code) && CODE_REGEXP.test(code));
}

function hasErrorCodes(answer) {
  const codes = answer[ERROR_CODES_FIELD];

  return isArray(codes)
    ? codes.length > 0
    : codes !== undefined && codes !== null;
}

function isClientRefusal(answer) {
  const codes = answer[ERROR_CODES_FIELD];

  return answer.success !== true && isNonEmptyArray(codes) && codes.every((code) => CLIENT_CODES.includes(code));
}

// A success with a code is one past the free quota, a static 0.9 for bots too; a success without a score is that of a
// v2 key, which never scores.
function findFailedCheck(answer) {
  if (answer.success !== true) {
    return hasErrorCodes(answer)
      ? CHECK.ERROR_CODES
      : CHECK.SUCCESS;
  }

  if (hasErrorCodes(answer)) {
    return CHECK.ERROR_CODES;
  }

  return isNumberInRange(answer.score, MIN_SCORE, MAX_SCORE)
    ? null
    : CHECK.SCORE;
}

function toInvalidAnswer(details, check, answer, config) {
  const codes = readErrorCodes(answer);

  return toUpstreamAppError(new UpstreamError(UPSTREAM_FAILURE.INVALID_ANSWER, {
    ...details,
    check,
    errorCodes: codes.length
      ? truncate(codes.join(CODE_SEPARATOR), config.http.errorBodyMaxLength)
      : undefined,
  }));
}

function toLowerText(value) {
  return isString(value)
    ? value.toLowerCase()
    : null;
}

function readAnsweredAction(value) {
  return isString(value) && value.length <= ANSWERED_ACTION_MAX_LENGTH && ANSWERED_ACTION_REGEXP.test(value)
    ? value
    : undefined;
}

// The pages a token may come from are those a browser may write from, for the origin check: with the domain check of
// the key off in the console of Google, only this one is left.
function isAllowedHostname(hostname, corsConfig) {
  return corsConfig.allowedOrigins.some((origin) => new URL(origin).hostname === hostname);
}

// Google compares an action in any case.
function judgeAnswer(answer, { action, config }) {
  const hostname = toLowerText(answer.hostname);

  if (!isAllowedHostname(hostname, config.cors)) {
    return refuse(CAPTCHA_REFUSAL.FOREIGN_HOSTNAME, {
      hostname: isHostname(hostname)
        ? hostname
        : undefined,
    });
  }

  if (toLowerText(answer.action) !== action) {
    return refuse(CAPTCHA_REFUSAL.WRONG_ACTION, { answeredAction: readAnsweredAction(answer.action) });
  }

  return { isPassed: true, score: answer.score, isLowScore: answer.score < config.captcha.lowScore };
}

function readVerdict({ status, text, durationMs }, { action, config }) {
  const details = {
    service: SERVICE,
    method: HTTP_METHOD.POST,
    url: maskUrl(config.captcha.verifyUrl),
    status,
    durationMs,
  };

  if (!isSuccessStatus(status)) {
    throw toUpstreamAppError(new UpstreamError(UPSTREAM_FAILURE.STATUS, details));
  }

  const answer = parseJsonObject(text);

  if (answer === null) {
    throw toUpstreamAppError(new UpstreamError(UPSTREAM_FAILURE.INVALID_ANSWER, { ...details, check: CHECK.JSON }));
  }

  if (isClientRefusal(answer)) {
    const errorCodes = answer[ERROR_CODES_FIELD];
    const reason = errorCodes.includes(EXPIRED_CODE)
      ? CAPTCHA_REFUSAL.EXPIRED_TOKEN
      : CAPTCHA_REFUSAL.INVALID_TOKEN;

    return refuse(reason, { errorCodes });
  }

  const failedCheck = findFailedCheck(answer);

  if (failedCheck !== null) {
    throw toInvalidAnswer(details, failedCheck, answer, config);
  }

  return judgeAnswer(answer, { action, config });
}

// Resolves with { isPassed: true, score, isLowScore }, or with { isPassed: false, reason } and what tells the reason in
// the log, for a token a new one mends. Any other answer and a failure of the way there is UPSTREAM_ERROR with an
// UpstreamError that names the call, its status and the check: the secret, the key or Google is at fault.
export async function verifyCaptcha(token, { action } = {}) {
  assertCaptchaAction(action, VERIFY_SIGNATURE);

  const { config } = getContext();
  const { secret, verifyUrl } = config.captcha;

  if (secret === null) {
    throw new TypeError(`${VERIFY_SIGNATURE} requires config.captcha.secret: without it nothing is checked`);
  }

  const tokenRefusal = findTokenRefusal(token);

  if (tokenRefusal !== null) {
    return refuse(tokenRefusal);
  }

  const result = await fetchUpstream(verifyUrl, {
    service: SERVICE,
    method: HTTP_METHOD.POST,
    headers: { [HEADER.ACCEPT]: MEDIA_TYPE.JSON, [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED },
    body: new URLSearchParams({ secret, response: token }).toString(),
    secrets: [secret, token],
  });

  return readVerdict(result, { action, config });
}
