import { readEnvList } from '#config/env.js';
import { normalizeEmail } from '#utils/string.js';

export function createAuthConfig(env) {
  return Object.freeze({
    adminEmails: Object.freeze(readEnvList(env.APP_ADMIN_EMAILS).map((email) => normalizeEmail(email))),

    accessSecret: env.APP_JWT_ACCESS_SECRET,
    refreshSecret: env.APP_JWT_REFRESH_SECRET,

    accessSecretPrevious: env.APP_JWT_ACCESS_SECRET_PREVIOUS ?? null,
    refreshSecretPrevious: env.APP_JWT_REFRESH_SECRET_PREVIOUS ?? null,

    // Whole seconds: one number of them is the lifetime of a token, of its cookie and of its marker.
    accessTtl: '10m',
    refreshTtl: '30d',

    sessionMaxAge: '90d',

    // A browser keeps no cookie above 4096 bytes, its name and attributes included.
    accessTokenMaxBytes: 4000,

    maxSessions: 5,

    // Under config.app.apiPrefix: the refresh cookie rides to this route only.
    refreshRoute: '/v1/auth/refresh',

    registryMemoryTtl: '2s',
    registryMemoryMaxEntries: 10_000,

    // Above db.connectTimeout and db.statementTimeout, so that the failure itself comes first.
    readTimeout: '5s',

    // Above db.lockWaitTimeout in the whole seconds the server counts, which a rotation may wait for a row.
    rotateTimeout: '10s',
  });
}
