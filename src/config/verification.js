// Static: the schema of a code reads it when its module loads, before any config exists. Six digits, not four: a confirmed
// email is the key a sign-in through a provider merges an account by.
export const VERIFICATION_CODE_LENGTH = 6;

export function createVerificationConfig() {
  return Object.freeze({
    // How long a code may be typed after it is sent.
    ttl: '10m',

    // A new code of a contact type waits this long after the last one that may still be typed.
    cooldown: '1m',

    // The wrong codes that use a code up.
    maxAttempts: 3,

    // The codes a user may be sent within dailyWindow, of every contact type together.
    dailyLimit: 10,

    // The codes one mailbox may be sent within dailyWindow by all the other users together. Above dailyLimit, so no single
    // account can use up an address before its owner asks for a code.
    addressDailyLimit: 20,

    dailyWindow: '1d',
  });
}
