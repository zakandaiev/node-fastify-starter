import { findEnabledProvider, findProvider } from '#core/auth/oauth/provider.js';
import { AppError } from '#core/error/index.js';
import { readProviderSettings } from '#core/notification/providers/index.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { readPersonLimitKey } from '#core/rate-limit/index.js';
import { readInitData } from '#core/telegram/init-data.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { hmac } from '#utils/hash.js';

const KEY_SEPARATOR = ':';
const LIMIT_KEY_OPTIONS = Object.freeze({ encoding: 'base64url' });

// On while config.oauth.miniApp is there and the bot of the Telegram channel is set: initData is signed by its token.
export function readMiniAppSettings(config) {
  const miniApp = config.oauth.miniApp ?? null;
  const bot = readProviderSettings(config, telegramProvider);
  const provider = miniApp === null
    ? null
    : findProvider(config.oauth, miniApp.providerId);

  if (provider === null || bot === null) {
    return null;
  }

  return {
    provider,
    botToken: bot.botToken,
    maxAge: miniApp.maxAge,
    clockSkew: miniApp.clockSkew,
  };
}

export function findSignInProvider(config, providerId) {
  const enabled = findEnabledProvider(config.oauth, providerId);

  if (enabled !== null) {
    return enabled;
  }

  const settings = readMiniAppSettings(config);

  return settings !== null && settings.provider.id === providerId
    ? settings.provider
    : null;
}

// The profile signInWithProvider() takes: the Telegram id is the subject the record of OIDC reads too, and no email
// comes with it. The claims are the user of initData alone, never its signature.
export function readMiniAppProfile(settings, initData) {
  const { user, failedCheck } = readInitData(initData, settings);

  if (user === null) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR, { cause: { check: failedCheck } });
  }

  return {
    subject: String(user.id),
    email: null,
    isEmailVerified: false,
    firstName: user.first_name,
    lastName: user.last_name,
    pictureUrl: user.photo_url,
    claims: user,
  };
}

// The Telegram id is that of the chat of its user with the bot, which no log holds: the key, which the reports of the
// limiter name, carries its HMAC by the token of the bot.
export function readMiniAppLimitKey(request) {
  const settings = readMiniAppSettings(request.server.config);
  const { user } = readInitData(request.body?.initData, settings);

  return readPersonLimitKey(request, user === null
    ? null
    : `${settings.provider.id}${KEY_SEPARATOR}${hmac(String(user.id), settings.botToken, LIMIT_KEY_OPTIONS)}`);
}
