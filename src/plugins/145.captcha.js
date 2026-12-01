import { alert } from '#core/alert/index.js';
import { readRouteName } from '#core/alert/message.js';
import { assertCaptchaConfig, verifyCaptcha } from '#core/captcha/index.js';
import { AppError } from '#core/error/index.js';
import { readLimitKey } from '#core/rate-limit/index.js';
import { CAPTCHA_DECORATOR } from '#core/schema/route.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import fp from 'fastify-plugin';

const KEY_SEPARATOR = ':';

const REFUSED = Object.freeze({
  kind: 'captcha-refused',
  title: 'Captcha check refused',
  message: 'A request came to a route with a captcha without a token Google takes for it: a bot is refused so, and so is a user of a frontend that sends none, sends one twice or for another action, or runs on a host outside the origins of the app',
});

const LOW_SCORE = Object.freeze({
  kind: 'captcha-low-score',
  title: 'Captcha low score, request allowed',
  message: 'Google scored a request below config.captcha.lowScore and it went through: real people get 0.3 without billing, and a run of these is a bot that passes the captcha',
});

const ON_MESSAGE = 'Captcha checks are on';
const OFF_MESSAGE = 'Captcha checks are off: APP_RECAPTCHA_SECRET is not set, so the routes with security.captcha take requests unchecked';

// Not awaited: alert() never rejects, and the answer does not wait for the channels. One alert for a route, a reason and
// a client: one that fails and then passes must not mute the refusals of every other for the hour of the dedupe. The
// refusal itself is told by the line of the error handler, from its cause.
function reportRefusal(request, refusal) {
  const route = readRouteName(request);

  alert({
    title: REFUSED.title,
    dedupeKey: [REFUSED.kind, route, refusal.reason, refusal.bucket].join(KEY_SEPARATOR),
    error: { message: REFUSED.message, route, ...refusal },
    throttleClass: THROTTLE_CLASS.WARNING,
    request,
  });
}

function reportLowScore(request, details) {
  const route = readRouteName(request);

  request.log.warn({ captcha: { route, ...details } }, LOW_SCORE.title);
  alert({
    title: LOW_SCORE.title,
    dedupeKey: [LOW_SCORE.kind, route, details.bucket].join(KEY_SEPARATOR),
    error: { message: LOW_SCORE.message, route, ...details },
    throttleClass: THROTTLE_CLASS.WARNING,
    request,
  });
}

// The client is named by the key of the limiter: a public route has no request.user, a token may still name its user.
// The key is no field name: the logger hides the value of a field whose name holds "key".
function createCaptchaGuard(action, lowScore) {
  async function guardCaptcha(request) {
    const { isPassed, ...verdict } = await verifyCaptcha(request.headers[HEADER.X_CAPTCHA_TOKEN], { action });

    if (!isPassed) {
      const refusal = { action, ...verdict, bucket: readLimitKey(request) };

      reportRefusal(request, refusal);

      throw new AppError(ERROR_CODE.CAPTCHA_ERROR, { cause: refusal });
    }

    if (verdict.isLowScore) {
      reportLowScore(request, {
        action,
        score: verdict.score,
        lowScore,
        bucket: readLimitKey(request),
      });
    }

    return true;
  }

  return guardCaptcha;
}

// Behind the hooks of the limiter, auth and the guard of scopes, which earlier onRoute hooks have put last: a request they
// refuse spends no check, and the alert knows its user. Before the body is read: a refused form stores no file. The list
// is a new one: its author may share theirs between routes.
function guardRoute(routeOptions, lowScore) {
  const action = routeOptions.security?.captcha;

  if (action !== undefined) {
    routeOptions.onRequest = [...[routeOptions.onRequest ?? []].flat(), createCaptchaGuard(action, lowScore)];
  }
}

// Without the secret no hook is put on a route, while the route hook still checks what a route declares.
async function useCaptcha(fastify) {
  const captchaConfig = fastify.config.captcha;

  assertCaptchaConfig(captchaConfig);
  fastify.decorateRequest(CAPTCHA_DECORATOR, null);

  if (captchaConfig.secret === null) {
    fastify.log.info(OFF_MESSAGE);

    return false;
  }

  fastify.addHook('onRoute', (routeOptions) => guardRoute(routeOptions, captchaConfig.lowScore));
  fastify.log.info({ captcha: { lowScore: captchaConfig.lowScore } }, ON_MESSAGE);

  return true;
}

export default fp(useCaptcha, { name: 'captcha' });
