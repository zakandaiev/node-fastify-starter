import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { TEST_ENV } from '#root/tests/helper/config.js';
import { createSmsReceiver } from '#root/tests/helper/sms.js';

const SITEVERIFY_PATH = '/recaptcha/api/siteverify';

export const CAPTCHA_TEST_ENV = Object.freeze({ APP_RECAPTCHA_SECRET: '6LcTestSecretOfTheReceiver_0123456789-abc' });

export const CAPTCHA_TEST_TOKEN = '03AFcWeA4test-token_of.the~receiver';

export const CAPTCHA_TEST_HOSTNAME = TEST_ENV.APP_HOST;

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
