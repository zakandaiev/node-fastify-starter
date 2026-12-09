import { CONTACT_TYPE } from '#enums/contact-type.js';

// Static: the schema of a code reads it when its module loads, before any config exists.
export const VERIFICATION_CODE_LENGTH = 6;

export function createVerificationConfig() {
  return Object.freeze({
    ttl: '10m',

    cooldown: '1m',

    maxAttempts: 3,

    dailyLimit: 10,

    // Above dailyLimit, so no single account can use up an address before its owner asks for a code.
    addressDailyLimit: 20,

    typeDailyLimits: Object.freeze({
      [CONTACT_TYPE.PHONE]: 1000,
    }),

    dailyWindow: '1d',
  });
}
