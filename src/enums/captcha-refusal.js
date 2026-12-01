// Why a captcha check refused a request: the log line and the alert say it, the answer never does.
export const CAPTCHA_REFUSAL = Object.freeze({
  MISSING_TOKEN: 'missing-token',
  MALFORMED_TOKEN: 'malformed-token',
  INVALID_TOKEN: 'invalid-token',
  EXPIRED_TOKEN: 'expired-token',
  FOREIGN_HOSTNAME: 'foreign-hostname',
  WRONG_ACTION: 'wrong-action',
});
