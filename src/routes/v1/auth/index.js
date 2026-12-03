import { readMiniAppLimitKey, readMiniAppSettings } from '#core/auth/mini-app.js';
import { toFailureLocation } from '#core/auth/oauth/flow.js';
import { assertOauthConfig, listEnabledProviders } from '#core/auth/oauth/provider.js';
import { assertNativeSettings, readNativeSettings } from '#core/auth/sign-in-code.js';
import { readBodyRefreshLimitKey, readRefreshLimitKey } from '#core/rate-limit/index.js';
import { AUTH_ROUTE } from '#enums/auth-route.js';
import {
  CALLBACK_PATH,
  getMe,
  getMeSchema,
  getProviders,
  getProvidersSchema,
  getSignIn,
  getSignInCallback,
  getSignInCallbackSchema,
  getSignInSchema,
  hideOffLoopback,
  MINI_APP_PATH,
  postLoginDev,
  postLoginDevSchema,
  postLogout,
  postLogoutSchema,
  postMiniApp,
  postMiniAppSchema,
  postRefresh,
  postRefreshSchema,
  postToken,
  postTokenRefresh,
  postTokenRefreshSchema,
  postTokenSchema,
} from './controller.js';

const SIGN_IN_MESSAGE = 'Sign-in is set up';
const NOBODY_MESSAGE = 'Nobody can sign in: no provider has both of its credentials (APP_OAUTH_<ID>_CLIENT_ID, APP_OAUTH_<ID>_CLIENT_SECRET), the Mini App has no bot (APP_TELEGRAM_BOT_TOKEN, APP_TELEGRAM_BOT_USERNAME) or is off in config.oauth.miniApp, and the dev sign-in is there in dev mode alone';

function logSignIn(fastify, { providers, miniApp, native }) {
  const { isDev } = fastify.config.app;
  const isMiniAppOn = miniApp !== null;

  fastify.log.info({
    signIn: {
      providers: providers.map((provider) => provider.id),
      isMiniAppOn,
      isNativeOn: native !== null,
      isDevSignInOn: isDev,
    },
  }, SIGN_IN_MESSAGE);

  if (!providers.length && !isMiniAppOn && !isDev) {
    fastify.log.warn(NOBODY_MESSAGE);
  }
}

// A provider without both of its credentials has no routes: its start and its callback are the 404 of an unknown path.
// No HEAD twin: it would run the handler of the GET.
function useProviderRoutes(fastify, provider) {
  const path = `/${provider.id}`;
  const options = {
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
    exposeHeadRoute: false,
    config: { providerId: provider.id, failureLocation: toFailureLocation },
  };

  fastify.get(path, { ...options, schema: getSignInSchema }, getSignIn);
  fastify.get(`${path}${CALLBACK_PATH}`, { ...options, schema: getSignInCallbackSchema }, getSignInCallback);
}

function useMiniAppRoute(fastify, miniApp) {
  fastify.post(`/${miniApp.provider.id}${MINI_APP_PATH}`, {
    schema: postMiniAppSchema,
    security: { auth: false, rateLimit: { ...fastify.config.rateLimit.routes.auth, bodyKey: readMiniAppLimitKey } },
  }, postMiniApp);
}

// The code is past guessing: the exchange counts by the address, against a flood. The refresh counts by the person of the
// token in its body.
function useNativeRoutes(fastify) {
  const { auth } = fastify.config.rateLimit.routes;

  fastify.post(`/${AUTH_ROUTE.TOKEN}`, {
    schema: postTokenSchema,
    security: { auth: false, rateLimit: auth },
  }, postToken);

  fastify.post(`/${AUTH_ROUTE.TOKEN}/${AUTH_ROUTE.REFRESH}`, {
    schema: postTokenRefreshSchema,
    security: { auth: false, rateLimit: { ...auth, bodyKey: readBodyRefreshLimitKey } },
  }, postTokenRefresh);
}

function useDevRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.LOGIN_DEV}`, {
    schema: postLoginDevSchema,
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
    onRequest: hideOffLoopback,
  }, postLoginDev);
}

export default async function useAuthRoutes(fastify) {
  const { app, oauth, rateLimit } = fastify.config;

  assertOauthConfig(oauth);
  assertNativeSettings(fastify.config);

  const providers = listEnabledProviders(oauth);
  const miniApp = readMiniAppSettings(fastify.config);
  const native = readNativeSettings(fastify.config);

  fastify.get(`/${AUTH_ROUTE.ME}`, {
    schema: getMeSchema,
    security: { auth: true },
  }, getMe);

  fastify.get(`/${AUTH_ROUTE.PROVIDERS}`, {
    schema: getProvidersSchema,
    security: { auth: false },
  }, getProviders);

  fastify.post(`/${AUTH_ROUTE.REFRESH}`, {
    schema: postRefreshSchema,
    security: { auth: false, rateLimit: { ...rateLimit.routes.auth, key: readRefreshLimitKey } },
  }, postRefresh);

  fastify.post(`/${AUTH_ROUTE.LOGOUT}`, {
    schema: postLogoutSchema,
    security: { auth: true },
  }, postLogout);

  providers.forEach((provider) => useProviderRoutes(fastify, provider));

  // Without the bot, or with config.oauth.miniApp off, the route is the 404 of an unknown path.
  if (miniApp !== null) {
    useMiniAppRoute(fastify, miniApp);
  }

  // Without a deep link in config.oauth.native, the routes of a native app are the 404 of an unknown path.
  if (native !== null) {
    useNativeRoutes(fastify);
  }

  if (app.isDev) {
    useDevRoute(fastify);
  }

  logSignIn(fastify, { providers, miniApp, native });
}
