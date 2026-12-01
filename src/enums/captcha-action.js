// What a frontend passes to grecaptcha.execute() for the route that names it in security.captcha. Google takes letters,
// digits, "_" and "/" alone, and compares them in any case.
export const CAPTCHA_ACTION = Object.freeze({
  PHONE_CODE: 'phone_code',
});
