import { findProvider, hasSigningKey } from '#core/auth/oauth/provider.js';

// On while config.oauth.appleNative lists the bundle id of an app and its record has the key that signs the client
// secret of each app.
export function readAppleNativeSettings(config) {
  const { providerId, bundleIds } = config.oauth.appleNative;
  const provider = findProvider(config.oauth, providerId);

  return bundleIds.length && hasSigningKey(provider)
    ? { provider, bundleIds }
    : null;
}
