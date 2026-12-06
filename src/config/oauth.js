import { readEnvList } from '#config/env.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import { unique } from '#utils/array.js';
import { freezeDeep } from '#utils/object.js';

const CREDENTIAL_PREFIX = 'APP_OAUTH_';
const APPLE_ISSUER = 'https://appleid.apple.com';

// What sets one provider apart from another lives in its record: another provider is one more record. A record is on
// when env gives its client id with its secret, or with the key that signs one.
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

    // The claim names a picture of 96 pixels, "=s96-c" at the end of its address: the copy asks for the size of the
    // avatar first, and for the address of the claim when that fails.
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

    // The client secret is a JWT the app signs with the key of its team, for the client of each call.
    clientSecretJwt: { audience: APPLE_ISSUER, ttl: '1h' },
    claims: {
      subject: 'sub',
      email: 'email',
      isEmailVerified: 'email_verified',
    },

    // The name is no claim: Apple posts it once, at the first consent, as JSON in the form of the callback.
    formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },

    // A deleted user's grant goes back to Apple, as the App Store asks of an app that offers Sign in with Apple.
    revocationUrl: `${APPLE_ISSUER}/auth/revoke`,
  },
]);

// APP_OAUTH_<ID>_CLIENT_ID and APP_OAUTH_<ID>_CLIENT_SECRET, with the id in upper case and "_" in place of "-"; a record
// that signs its client secret reads the team, the key and its id in place of the secret.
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

    // How long the cookies of one sign-in live: the time a user has at the provider.
    stateTtl: '10m',

    // A call of the token endpoint, which the browser waits for on the callback.
    timeout: '10s',

    // The most a worker waits for the picture of a provider it copies to an empty avatar, whatever addresses it tries.
    pictureTimeout: '5s',

    // Paths of the site: where a sign-in ends without a target of its own, and where a failed one is told of.
    successPath: '/',
    failurePath: '/auth/login',

    // The pages of signing in and out: a target inside them is refused, since after the sign-in it would end it or loop.
    signInSection: '/auth',

    // The sign-in of a Telegram Mini App by its initData, on while the bot of the Telegram channel is set; null turns it
    // off and keeps the bot for notifications alone. The token of that bot signs every initData.
    miniApp: {
      // The record whose identities it signs in to: its subject is the Telegram id, which is all initData proves.
      providerId: 'telegram',

      // The oldest auth_date taken, which is when the Mini App was opened: a longer window only lengthens the replay of
      // an initData that has leaked.
      maxAge: '1h',

      // How far ahead of this clock an auth_date may be: it is set by the clock of Telegram.
      clockSkew: '1m',
    },

    // The sign-in of a native app through the system browser, on while the list holds a deep link: the callback hands the
    // finished sign-in to the deep link the app named, by a one-time code the app exchanges for its tokens.
    native: {
      redirectUris: unique(readEnvList(env.APP_NATIVE_REDIRECT_URIS)),

      // How long the app has to exchange the code it got.
      codeTtl: '1m',
    },

    // The sign-in of an app through the sheet of Sign in with Apple, on while env lists the bundle ids of the apps and the
    // record has its key: the app hands over the authorization code of the sheet, which is exchanged as that app.
    appleNative: {
      providerId: 'apple',
      bundleIds: unique(readEnvList(env.APP_OAUTH_APPLE_BUNDLE_IDS)),
    },
  });
}
