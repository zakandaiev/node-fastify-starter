import { getContext } from '#core/context/index.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import { inspect } from 'node:util';

export function toSiteUrl(path) {
  if (!isSafeRedirectPath(path)) {
    throw new TypeError(`toSiteUrl(path) requires a path of the site, such as "/settings/sessions": received ${inspect(path)}`);
  }

  return `${getContext().config.app.siteUrl}${path}`;
}
