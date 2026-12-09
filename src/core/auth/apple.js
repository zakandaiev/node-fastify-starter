import { findProvider, hasSigningKey } from '#core/auth/oauth/provider.js';

export function readAppleNativeSettings(config) {
  const { providerId, bundleIds } = config.oauth.appleNative;
  const provider = findProvider(config.oauth, providerId);

  return bundleIds.length && hasSigningKey(provider)
    ? { provider, bundleIds }
    : null;
}
