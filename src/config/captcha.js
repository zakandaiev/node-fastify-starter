// www.recaptcha.net serves the same check where www.google.com is blocked.
const VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

export function createCaptchaConfig(env) {
  return Object.freeze({
    // The legacy secret of a reCAPTCHA v3 (score) key: security.captcha is checked while it is there, null otherwise.
    secret: env.APP_RECAPTCHA_SECRET ?? null,

    verifyUrl: VERIFY_URL,

    // A lower score lets the request through with an alert, never refuses it: without billing Google gives only 0.1, 0.3,
    // 0.7 and 0.9, and real people get 0.3.
    lowScore: 0.5,
  });
}
