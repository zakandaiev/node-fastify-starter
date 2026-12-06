import { readAppleNativeSettings } from '#core/auth/apple.js';
import { readMiniAppLimitKey, readMiniAppSettings } from '#core/auth/mini-app.js';
import { toFailureLocation, toFormFailureLocation } from '#core/auth/oauth/flow.js';
import { assertOauthConfig, listEnabledProviders } from '#core/auth/oauth/provider.js';
import { assertNativeSettings, readNativeSettings } from '#core/auth/sign-in-code.js';
import { readBodyRefreshLimitKey, readRefreshLimitKey } from '#core/rate-limit/index.js';
import { useFormParser } from '#core/schema/form.js';
import { AUTH_ROUTE } from '#enums/auth-route.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import {
  APPLE_NATIVE_PATH,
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
  postAppleNative,
  postLoginDev,
  postLoginDevSchema,
  postLogout,
  postLogoutSchema,
  postMiniApp,
  postMiniAppSchema,
  postRefresh,
  postRefreshSchema,
  postSignInCallback,
  postToken,
  postTokenRefresh,
  postTokenRefreshSchema,
  postTokenSchema,
  readAppleNativeSchema,
  readFormCallbackSchema,
} from './controller.js';

const SIGN_IN_MESSAGE = 'Sign-in is set up';
const NOBODY_MESSAGE = 'Nobody can sign in: no provider has its credentials (APP_OAUTH_<ID>_CLIENT_ID with APP_OAUTH_<ID>_CLIENT_SECRET, or with the key that signs the secret of Apple), the Mini App has no bot (APP_TELEGRAM_BOT_TOKEN, APP_TELEGRAM_BOT_USERNAME) or is off in config.oauth.miniApp, no Apple app is listed (APP_OAUTH_APPLE_BUNDLE_IDS), and the dev sign-in is there in dev mode alone';

function logSignIn(fastify, {
  providers,
  miniApp,
  native,
  appleNative,
}) {
  const { isDev } = fastify.config.app;
  const isMiniAppOn = miniApp !== null;
  const isAppleNativeOn = appleNative !== null;

  fastify.log.info({
    signIn: {
      providers: providers.map((provider) => provider.id),
      isMiniAppOn,
      isNativeOn: native !== null,
      isAppleNativeOn,
      isDevSignInOn: isDev,
    },
  }, SIGN_IN_MESSAGE);

  if (!providers.length && !isMiniAppOn && !isAppleNativeOn && !isDev) {
    fastify.log.warn(NOBODY_MESSAGE);
  }
}

// A provider that posts its answer posts it from its own page: the callback takes that POST from the origin of the page
// alone, and sends it on to the GET. Its form parser lives in a scope of its own, so a form posted to any other route is
// still a 415.
async function useFormCallback(fastify, { provider, shared }) {
  useFormParser(fastify);
  fastify.post(`/${provider.id}${CALLBACK_PATH}`, {
    schema: readFormCallbackSchema(provider),
    security: { ...shared.security, crossSiteOrigins: [new URL(provider.authorizationUrl).origin] },
    config: { ...shared.config, failureLocation: toFormFailureLocation },
  }, postSignInCallback);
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

  if (provider.responseMode === RESPONSE_MODE.FORM_POST) {
    fastify.register(useFormCallback, { provider, shared: options });
  }
}

function useMiniAppRoute(fastify, miniApp) {
  fastify.post(`/${miniApp.provider.id}${MINI_APP_PATH}`, {
    schema: postMiniAppSchema,
    security: { auth: false, rateLimit: { ...fastify.config.rateLimit.routes.auth, bodyKey: readMiniAppLimitKey } },
  }, postMiniApp);
}

// The code is past guessing: the exchange counts by the address, against a flood.
function useCodeExchangeRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.TOKEN}`, {
    schema: postTokenSchema,
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
  }, postToken);
}

// The refresh counts by the person of the token in its body.
function useTokenRefreshRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.TOKEN}/${AUTH_ROUTE.REFRESH}`, {
    schema: postTokenRefreshSchema,
    security: { auth: false, rateLimit: { ...fastify.config.rateLimit.routes.auth, bodyKey: readBodyRefreshLimitKey } },
  }, postTokenRefresh);
}

// The authorization code of the sheet is past guessing, and Apple spends it at the first exchange: the route counts by
// the address, against a flood.
function useAppleNativeRoute(fastify, settings) {
  fastify.post(`/${settings.provider.id}${APPLE_NATIVE_PATH}`, {
    schema: readAppleNativeSchema(settings),
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
  }, postAppleNative);
}

function useDevRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.LOGIN_DEV}`, {
    schema: postLoginDevSchema,
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
    onRequest: hideOffLoopback,
  }, postLoginDev);
}

// Each kind of app sign-in is the 404 of an unknown path while its settings are off.
function useAppSignInRoutes(fastify, { miniApp, native, appleNative }) {
  if (miniApp !== null) {
    useMiniAppRoute(fastify, miniApp);
  }

  if (native !== null) {
    useCodeExchangeRoute(fastify);
  }

  if (appleNative !== null) {
    useAppleNativeRoute(fastify, appleNative);
  }

  // A native app of either kind holds its pair.
  if (native !== null || appleNative !== null) {
    useTokenRefreshRoute(fastify);
  }
}

export default async function useAuthRoutes(fastify) {
  const { app, oauth, rateLimit } = fastify.config;

  assertOauthConfig(oauth);
  assertNativeSettings(fastify.config);

  const providers = listEnabledProviders(oauth);
  const miniApp = readMiniAppSettings(fastify.config);
  const native = readNativeSettings(fastify.config);
  const appleNative = readAppleNativeSettings(fastify.config);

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
  useAppSignInRoutes(fastify, { miniApp, native, appleNative });

  if (app.isDev) {
    useDevRoute(fastify);
  }

  logSignIn(fastify, {
    providers,
    miniApp,
    native,
    appleNative,
  });
}
