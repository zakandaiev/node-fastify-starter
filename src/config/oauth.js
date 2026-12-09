import { readEnvList } from '#config/env.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import { unique } from '#utils/array.js';
import { freezeDeep } from '#utils/object.js';

const CREDENTIAL_PREFIX = 'APP_OAUTH_';
const APPLE_ISSUER = 'https://appleid.apple.com';

const PROVIDERS = freezeDeep([
  {
    id: 'google',
    name: 'Google',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    authorizationParams: { prompt: 'select_account' },
    clientAuthentication: CLIENT_AUTHENTICATION.POST,
    claims: {
      subject: 'sub',
      email: 'email',
      isEmailVerified: 'email_verified',
      firstName: ['given_name', 'name'],
      lastName: 'family_name',
      picture: 'picture',
    },
    // What the address of the picture and each of its redirects may name, a host with its subdomains.
    pictureHosts: ['googleusercontent.com'],

    // The claim names a picture of 96 pixels, "=s96-c" at the end of its address.
    pictureSize: { pattern: /=s\d+(?=(?:-[a-z0-9]+)*$)/.source, replacement: '=s{size}' },
  },
  {
    id: 'telegram',
    name: 'Telegram',
    issuers: ['https://oauth.telegram.org'],
    authorizationUrl: 'https://oauth.telegram.org/auth',
    tokenUrl: 'https://oauth.telegram.org/token',
    scope: 'openid profile',
    authorizationParams: {},
    clientAuthentication: CLIENT_AUTHENTICATION.BASIC,
    // Its sub is not the id of the Telegram account, and a sign-in through a Mini App knows that id alone: both ways
    // must find one identity.
    claims: {
      subject: 'id',
      firstName: ['given_name', 'name'],
      lastName: 'family_name',
      picture: 'picture',
    },
    pictureHosts: ['t.me', 'telesco.pe'],
  },
  {
    id: 'apple',
    name: 'Apple',
    issuers: [APPLE_ISSUER],
    authorizationUrl: `${APPLE_ISSUER}/auth/authorize`,
    tokenUrl: `${APPLE_ISSUER}/auth/token`,

    // Apple documents name and email alone, and gives the id_token without openid.
    scope: 'name email',
    isOpenidOmitted: true,
    authorizationParams: {},

    // With a scope, Apple answers by a form its page posts: the callback takes the POST and sends the browser on to its
    // GET, where the cookies of the flow ride.
    responseMode: RESPONSE_MODE.FORM_POST,

    // Apple documents no PKCE: the nonce of the id_token binds the code to the flow.
    isPkceSupported: false,
    clientAuthentication: CLIENT_AUTHENTICATION.POST,

    clientSecretJwt: { audience: APPLE_ISSUER, ttl: '1h' },
    claims: {
      subject: 'sub',
      email: 'email',
      isEmailVerified: 'email_verified',
    },

    // The name is no claim: Apple posts it once, at the first consent, as JSON in the form of the callback.
    formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },

    revocationUrl: `${APPLE_ISSUER}/auth/revoke`,
  },
]);

export function toCredentialEnvNames(id) {
  const prefix = `${CREDENTIAL_PREFIX}${id.toUpperCase().replaceAll('-', '_')}`;

  return {
    clientId: `${prefix}_CLIENT_ID`,
    clientSecret: `${prefix}_CLIENT_SECRET`,
    teamId: `${prefix}_TEAM_ID`,
    keyId: `${prefix}_KEY_ID`,
    privateKey: `${prefix}_PRIVATE_KEY`,
  };
}

function withCredentials(provider, env) {
  const names = toCredentialEnvNames(provider.id);
  const credentials = {
    clientId: env[names.clientId] ?? null,
    clientSecret: env[names.clientSecret] ?? null,
  };

  if (provider.clientSecretJwt === undefined) {
    return { ...provider, ...credentials };
  }

  return {
    ...provider,
    ...credentials,
    teamId: env[names.teamId] ?? null,
    keyId: env[names.keyId] ?? null,
    privateKey: env[names.privateKey] ?? null,
  };
}

export function createOauthConfig(env) {
  return freezeDeep({
    providers: PROVIDERS.map((provider) => withCredentials(provider, env)),

    stateTtl: '10m',

    timeout: '10s',

    pictureTimeout: '5s',

    // Paths of the site.
    successPath: '/',
    failurePath: '/auth/login',

    // The pages of signing in and out: a target inside them is refused, since after the sign-in it would end it or loop.
    signInSection: '/auth',

    // On while the bot of config.notification.telegram is set, whose token signs every initData.
    miniApp: {
      // The subject of its record is the Telegram id, which is all initData proves.
      providerId: 'telegram',

      // auth_date is when the Mini App was opened: a longer window only lengthens the replay of a leaked initData.
      maxAge: '1h',

      clockSkew: '1m',
    },

    native: {
      redirectUris: unique(readEnvList(env.APP_NATIVE_REDIRECT_URIS)),

      codeTtl: '1m',
    },

    appleNative: {
      providerId: 'apple',
      bundleIds: unique(readEnvList(env.APP_OAUTH_APPLE_BUNDLE_IDS)),
    },
  });
}
