import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { TEST_ENV } from '#root/tests/helper/config.js';
import { createSmsReceiver } from '#root/tests/helper/sms.js';

const SITEVERIFY_PATH = '/recaptcha/api/siteverify';

// Never a real key: the checks of the tests go to the receiver below. The secret has the format the env schema takes.
export const CAPTCHA_TEST_ENV = Object.freeze({ APP_RECAPTCHA_SECRET: '6LcTestSecretOfTheReceiver_0123456789-abc' });

export const CAPTCHA_TEST_TOKEN = '03AFcWeA4test-token_of.the~receiver';

// The host of the app of the tests, the one page a token may come from there.
export const CAPTCHA_TEST_HOSTNAME = TEST_ENV.APP_HOST;

// What siteverify gives for a token of a v3 key: by default a pass of the action of the phone code on the host of the tests.
export function answerSiteverify({
  action = CAPTCHA_ACTION.PHONE_CODE,
  score = 0.9,
  hostname = CAPTCHA_TEST_HOSTNAME,
  ...fields
} = {}) {
  return {
    status: 200,
    body: {
      success: true,
      challenge_ts: '2026-12-01T10:00:00Z',
      hostname,
      score,
      action,
      ...fields,
    },
  };
}

export function refuseSiteverify(...codes) {
  return { status: 200, body: { success: false, 'error-codes': codes } };
}

// A local siteverify, so that no test asks Google: the receiver of the SMS providers records the checks and answers them,
// by default with a pass.
export async function createSiteverifyReceiver(t, respond = () => answerSiteverify()) {
  const receiver = await createSmsReceiver(t, respond);
  const verifyUrl = `${receiver.url}${SITEVERIFY_PATH}`;

  return {
    ...receiver,
    verifyUrl,
    config: Object.freeze({ captcha: { verifyUrl } }),
    findChecks: () => receiver.findRequests(SITEVERIFY_PATH),
  };
}
