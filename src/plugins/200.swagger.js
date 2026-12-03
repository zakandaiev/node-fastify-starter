import { readScopeTerms } from '#core/authz/match.js';
import { addErrorCodes, addErrorResponses } from '#core/schema/create-schema.js';
import { dropSchemaMarkers, readDocumentedSchema } from '#core/schema/docs.js';
import { COOKIE } from '#enums/cookie.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { HEADER_TOKEN_REGEXP } from '#utils/header.js';
import { isObject } from '#utils/type.js';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import fp from 'fastify-plugin';

const OPENAPI_VERSION = '3.1.0';

const INDEX_PATH = '/';
const BOTH_SLASHES = 'both';

// The same access token rides in either of the first two: the cookie in a browser, the header for curl, tests and the
// Authorize button. An API key rides in the header too, on a route that takes one. Which operation takes them the
// security of its route tells.
const SECURITY_SCHEMES = Object.freeze({
  cookieAuth: { type: 'apiKey', in: 'cookie', name: COOKIE.ACCESS_TOKEN },
  bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  apiKeyAuth: { type: 'http', scheme: 'bearer' },
});

const TOKEN_SCHEME_NAMES = Object.freeze(['cookieAuth', 'bearerAuth']);
const KEY_SCHEME_NAMES = Object.freeze([...TOKEN_SCHEME_NAMES, 'apiKeyAuth']);

// What @fastify/swagger documents for a route without a response schema: a map of refusals alone would replace it.
const DEFAULT_RESPONSE = Object.freeze({ [HTTP_STATUS.OK]: { type: 'null', description: 'Default Response' } });

const CAPTCHA_STATUSES = Object.freeze([ERROR_CODE.CAPTCHA_ERROR, ERROR_CODE.UPSTREAM_ERROR].map((code) => ERROR_CATALOG[code].statusCode));
const IDEMPOTENCY_CODES = Object.freeze([ERROR_CODE.REQUEST_IN_PROGRESS, ERROR_CODE.IDEMPOTENCY_KEY_REUSED]);

// The "/" of a plugin with a prefix is served with the slash and without it, and the docs are given the former.
function readDocumentedUrl(url, { prefix, routePath, prefixTrailingSlash = BOTH_SLASHES }) {
  return prefix && routePath === INDEX_PATH && prefixTrailingSlash === BOTH_SLASHES
    ? prefix
    : url;
}

// OpenAPI 3.1 lets a requirement of an apiKey or an http scheme name roles: each term of the scopes is one, for
// either way the token rides in, and for an API key where the route takes one.
function toSecurityRequirements({ scopes, apiKey }) {
  const terms = scopes === undefined
    ? [[]]
    : readScopeTerms(scopes);
  const names = apiKey === true
    ? KEY_SCHEME_NAMES
    : TOKEN_SCHEME_NAMES;

  return terms.flatMap((term) => names.map((name) => ({ [name]: term })));
}

function documentSecurity(schema, security) {
  if (security?.auth !== true) {
    return schema;
  }

  const refusals = security.scopes === undefined
    ? [HTTP_STATUS.UNAUTHORIZED]
    : [HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.FORBIDDEN];

  return {
    ...schema,
    security: toSecurityRequirements(security),
    response: addErrorResponses(schema?.response ?? DEFAULT_RESPONSE, refusals),
  };
}

function withHeader(schema, name, property) {
  const headers = isObject(schema?.headers)
    ? schema.headers
    : { type: 'object' };

  return {
    ...schema,
    headers: {
      ...headers,
      properties: { ...headers.properties, [name]: property },
    },
  };
}

// A parameter, not a security scheme: the UI keeps what Authorize was given and sends it again, and a token is good for one
// check. Documented with the checks off too: the docs are served in dev mode, where the secret mostly is not.
function documentCaptcha(schema, security) {
  if (security?.captcha === undefined) {
    return schema;
  }

  return {
    ...withHeader(schema, HEADER.X_CAPTCHA_TOKEN, {
      type: 'string',
      description: `The token of grecaptcha.execute(siteKey, { action: '${security.captcha}' }) of a reCAPTCHA v3 key, good for one check within two minutes; checked while the server has APP_RECAPTCHA_SECRET`,
    }),
    response: addErrorResponses(schema?.response ?? DEFAULT_RESPONSE, CAPTCHA_STATUSES),
  };
}

// Not required: a request without the key runs unguarded, so the UI need not make one up for every try.
function documentIdempotency(schema, security, { ttl, keyMaxLength }) {
  if (security?.idempotency !== true) {
    return schema;
  }

  const response = addErrorResponses(schema?.response ?? DEFAULT_RESPONSE, [HTTP_STATUS.BAD_REQUEST]);

  return {
    ...withHeader(schema, HEADER.IDEMPOTENCY_KEY, {
      type: 'string',
      minLength: 1,
      maxLength: keyMaxLength,
      pattern: HEADER_TOKEN_REGEXP.source,
      description: `A key of one action of the user, such as a random UUID: a retry with the same key and request gets the first answer for ${ttl}`,
    }),
    response: addErrorCodes(response, HTTP_STATUS.CONFLICT, IDEMPOTENCY_CODES),
  };
}

function documentRoute({ schema, url, route }, idempotencyConfig) {
  const documented = documentSecurity(schema && readDocumentedSchema(schema), route.security);

  return {
    schema: documentIdempotency(documentCaptcha(documented, route.security), route.security, idempotencyConfig),
    url: readDocumentedUrl(url, route),
  };
}

// A shared schema (fastify.addSchema) that a route reaches by $ref goes to the components as it was added.
function documentComponents({ openapiObject }) {
  const { components } = openapiObject;

  if (!isObject(components?.schemas)) {
    return openapiObject;
  }

  return {
    ...openapiObject,
    components: {
      ...components,
      schemas: Object.fromEntries(Object.entries(components.schemas).map(([name, schema]) => [name, dropSchemaMarkers(schema)])),
    },
  };
}

// Dev mode only: in prod the plugin registers nothing, and /docs is the 404 of any unknown path.
async function useSwagger(fastify) {
  const {
    isDev,
    nameFormatted,
    version,
    description,
    docsPrefix,
  } = fastify.config.app;

  if (!isDev) {
    fastify.log.info('API docs are off: they are served in dev mode only');

    return false;
  }

  await fastify.register(fastifySwagger, {
    openapi: {
      openapi: OPENAPI_VERSION,
      info: { title: nameFormatted, version, description },
      components: { securitySchemes: SECURITY_SCHEMES },
    },
    transform: (route) => documentRoute(route, fastify.config.idempotency),
    transformObject: documentComponents,
  });

  await fastify.register(fastifySwaggerUi, {
    routePrefix: docsPrefix,
    uiConfig: {
      docExpansion: 'none',
      deepLinking: true,
      persistAuthorization: true,
    },
  });

  fastify.log.info({ docs: { prefix: docsPrefix } }, 'API docs are served');

  return true;
}

export default fp(useSwagger, { name: 'swagger' });
