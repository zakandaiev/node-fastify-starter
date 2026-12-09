import { createAppConfig } from '#config/app.js';
import { readEnvList } from '#config/env.js';
import { HEADER } from '#enums/header.js';

function toOrigin(value) {
  return new URL(value).origin;
}

export function createCorsConfig(env) {
  const { url, siteUrl } = createAppConfig(env);
  const origins = [url, siteUrl, ...readEnvList(env.APP_CORS_ORIGINS)].map((origin) => toOrigin(origin));

  return Object.freeze({
    // A browser leaves a default port out of an Origin: so does toOrigin() for one in APP_HOST or APP_SITE_HOST
    // ("app.example.com:443").
    allowedOrigins: Object.freeze([...new Set(origins)]),

    exposedHeaders: Object.freeze([HEADER.REQUEST_ID, HEADER.RETRY_AFTER]),

    preflightMaxAge: '10m',
  });
}
