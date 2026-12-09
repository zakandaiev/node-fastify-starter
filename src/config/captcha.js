const VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

export function createCaptchaConfig(env) {
  return Object.freeze({
    secret: env.APP_RECAPTCHA_SECRET ?? null,

    verifyUrl: VERIFY_URL,

    // Without billing Google gives only 0.1, 0.3, 0.7 and 0.9, and real people get 0.3: a lower score must only alert.
    lowScore: 0.5,
  });
}
