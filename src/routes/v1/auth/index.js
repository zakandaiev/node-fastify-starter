import { readAppleNativeSettings } from '#core/auth/apple.js';
import { readMiniAppLimitKey, readMiniAppSettings } from '#core/auth/mini-app.js';
import { toFailureLocation, toFormFailureLocation } from '#core/auth/oauth/flow.js';
import { assertOauthConfig, listEnabledProviders } from '#core/auth/oauth/provider.js';
import { assertNativeSettings, readNativeSettings } from '#core/auth/sign-in-code.js';
import { readBodyRefreshLimitKey, readRefreshLimitKey } from '#core/rate-limit/index.js';
import { useFormParser } from '#core/schema/form.js';
import { AUTH_ROUTE } from '#enums/auth-route.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import * as controller from './controller.js';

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

// The form parser lives in a scope of its own, so a form posted to any other route is still a 415.
async function useFormCallback(fastify, { provider, shared }) {
  useFormParser(fastify);
  fastify.post(`/${provider.id}${controller.CALLBACK_PATH}`, {
    schema: controller.readFormCallbackSchema(provider),
    security: { ...shared.security, crossSiteOrigins: [new URL(provider.authorizationUrl).origin] },
    config: { ...shared.config, failureLocation: toFormFailureLocation },
  }, controller.postSignInCallback);
}

// No HEAD twin: it would run the handler of the GET.
function useProviderRoutes(fastify, provider) {
  const path = `/${provider.id}`;
  const options = {
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
    exposeHeadRoute: false,
    config: { providerId: provider.id, failureLocation: toFailureLocation },
  };

  fastify.get(path, { ...options, schema: controller.getSignInSchema }, controller.getSignIn);
  fastify.get(`${path}${controller.CALLBACK_PATH}`, { ...options, schema: controller.getSignInCallbackSchema }, controller.getSignInCallback);

  if (provider.responseMode === RESPONSE_MODE.FORM_POST) {
    fastify.register(useFormCallback, { provider, shared: options });
  }
}

function useMiniAppRoute(fastify, miniApp) {
  fastify.post(`/${miniApp.provider.id}${controller.MINI_APP_PATH}`, {
    schema: controller.postMiniAppSchema,
    security: { auth: false, rateLimit: { ...fastify.config.rateLimit.routes.auth, bodyKey: readMiniAppLimitKey } },
  }, controller.postMiniApp);
}

function useCodeExchangeRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.TOKEN}`, {
    schema: controller.postTokenSchema,
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
  }, controller.postToken);
}

function useTokenRefreshRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.TOKEN}/${AUTH_ROUTE.REFRESH}`, {
    schema: controller.postTokenRefreshSchema,
    security: { auth: false, rateLimit: { ...fastify.config.rateLimit.routes.auth, bodyKey: readBodyRefreshLimitKey } },
  }, controller.postTokenRefresh);
}

function useAppleNativeRoute(fastify, settings) {
  fastify.post(`/${settings.provider.id}${controller.APPLE_NATIVE_PATH}`, {
    schema: controller.readAppleNativeSchema(settings),
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
  }, controller.postAppleNative);
}

function useDevRoute(fastify) {
  fastify.post(`/${AUTH_ROUTE.LOGIN_DEV}`, {
    schema: controller.postLoginDevSchema,
    security: { auth: false, rateLimit: fastify.config.rateLimit.routes.auth },
    onRequest: controller.hideOffLoopback,
  }, controller.postLoginDev);
}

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
    schema: controller.getMeSchema,
    security: { auth: true },
  }, controller.getMe);

  fastify.get(`/${AUTH_ROUTE.PROVIDERS}`, {
    schema: controller.getProvidersSchema,
    security: { auth: false },
  }, controller.getProviders);

  fastify.post(`/${AUTH_ROUTE.REFRESH}`, {
    schema: controller.postRefreshSchema,
    security: { auth: false, rateLimit: { ...rateLimit.routes.auth, key: readRefreshLimitKey } },
  }, controller.postRefresh);

  fastify.post(`/${AUTH_ROUTE.LOGOUT}`, {
    schema: controller.postLogoutSchema,
    security: { auth: true },
  }, controller.postLogout);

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
