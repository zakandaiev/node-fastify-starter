import { assertScopeRequirement } from '#core/authz/match.js';
import { assertCaptchaAction } from '#core/captcha/index.js';
import { AppError } from '#core/error/index.js';
import { assertRouteLimit } from '#core/rate-limit/index.js';
import { isJsonField, rememberSourceSchema } from '#core/schema/docs.js';
import { withFileFields } from '#core/schema/files.js';
import { guardRouteSchema } from '#core/schema/finite.js';
import { gateRouteSchema } from '#core/schema/gate.js';
import { BODY_PART, REQUEST_PARTS } from '#core/schema/walk.js';
import { FILE_OPTIONS, readFileOptions } from '#core/upload/options.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_METHOD, MUTATING_METHODS } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { toMimeEssence } from '#utils/mime.js';
import { findUnknownKey } from '#utils/object.js';
import {
  formatSchemaPointer,
  mapSchema,
  readSchemaTypes,
  SUBSCHEMA_MAP_KEYWORDS,
} from '#utils/schema.js';
import {
  isArray,
  isBoolean,
  isNonEmptyArray,
  isNonEmptyObject,
  isObject,
  isString,
} from '#utils/type.js';
import { isSecureWebUrl, isSerializedOrigin } from '#utils/validate.js';

const SUCCESS_CODE_REGEXP = /^2(?:\d\d|xx)$/i;
const REDIRECT_CODE_REGEXP = /^3(?:\d\d|xx)$/i;
const NO_CONTENT_CODE = String(HTTP_STATUS.NO_CONTENT);

const JSON_MEDIA_FRAGMENT = 'json';

const OBJECT_TYPE = 'object';
const ARRAY_TYPE = 'array';

// fast-json-stringify merges each branch into the schema that holds it ("if" is only tested),
// so a branch has to be a filter itself.
const BRANCH_LIST_KEYWORDS = Object.freeze(['anyOf', 'oneOf', 'allOf']);
const BRANCH_KEYWORDS = Object.freeze(['then', 'else']);
const MERGE_KEYWORDS = Object.freeze([...BRANCH_LIST_KEYWORDS, ...BRANCH_KEYWORDS]);

const PREFIX_REGEXP = /^\/[^/]+(?:\/[^/]+)*$/;

const PROPERTY_NAMES_KEYWORD = 'propertyNames';

// The path syntax of find-my-way, the router of Fastify: "::" is a colon, a "?" after the last parameter makes it optional,
// a name runs up to its regexp, a static part ("-" or "."), the next segment or the end, and "*" names none.
const OPTIONAL_PARAMETER_REGEXP = /(\/:[^/()]*?)\?(\/?)/;
const OPTIONAL_PARAMETER_REPLACEMENT = '$1$2';
const PARAMETER_REGEXP = /(?:[^:]|::)*:(?!:)([^(./-]*)/y;
const PARAMETER_REGEXP_OPEN = '(';
const REGEXP_ESCAPE = '\\';
const PARENTHESIS_DEPTHS = Object.freeze({ '(': 1, ')': -1 });

// The hooks Fastify reads from the options of a route.
const ROUTE_HOOK_NAMES = Object.freeze([
  'onRequest',
  'preParsing',
  'preValidation',
  'preHandler',
  'preSerialization',
  'onSend',
  'onResponse',
  'onTimeout',
  'onError',
  'onRequestAbort',
]);

// Put on requests by the auth plugin, the guard of scopes, the limiter, the captcha, idempotency, multipart and websocket
// plugins alone. A scope opened before such a plugin has none, whatever it decorates itself.
export const AUTH_DECORATOR = Symbol('auth');
export const SCOPES_DECORATOR = Symbol('scopes');
export const RATE_LIMIT_DECORATOR = Symbol('rate limit');
export const CAPTCHA_DECORATOR = Symbol('captcha');
export const IDEMPOTENCY_DECORATOR = Symbol('idempotency');
export const FILES_DECORATOR = Symbol('files');
export const SOCKET_DECORATOR = Symbol('socket');

// The mark defineSocket() puts on the handler it builds.
export const SOCKET_HANDLER = Symbol('socket handler');

const FILE_METHODS = Object.freeze([HTTP_METHOD.POST, HTTP_METHOD.PUT, HTTP_METHOD.PATCH]);

const SOCKET_REFUSED_PARTS = Object.freeze([BODY_PART, 'response']);

// A key no guard reads, such as a misspelt "scope", would leave the route to every user who signs in.
const SECURITY_KEYS = Object.freeze(['auth', 'scopes', 'rateLimit', 'captcha', 'idempotency', 'apiKey', 'crossSiteOrigins']);

// Where the origin check finds the origins security.crossSiteOrigins of a route adds to its list: its plugin copies them.
export const CROSS_SITE_ORIGINS_CONFIG = 'crossSiteOrigins';

function isUnderPrefix(url, prefix) {
  return url === prefix || url.startsWith(`${prefix}/`);
}

function isTypedMap(map) {
  return isObject(map) && Object.values(map).every((schema) => isTypedSchema(schema));
}

// json() and a map of keys are open forms, taken only as the value of a field that has a name: as "data" itself,
// a row of a list, a branch or a value of another map they would let every column of their type out.
function isTypedProperties(properties) {
  return isObject(properties) && Object.values(properties).every((schema) => isJsonField(schema) || isTypedSchema(schema, true));
}

// Anything but undefined and false opens the object: the serializer takes any value there for a schema.
function isClosedRest(additionalProperties) {
  return additionalProperties === undefined || additionalProperties === false;
}

function hasMapKeys({ patternProperties, additionalProperties }) {
  return patternProperties !== undefined || !isClosedRest(additionalProperties);
}

function opensNothing({
  properties,
  patternProperties,
  additionalProperties,
  items,
}) {
  return (isClosedRest(additionalProperties) || isTypedSchema(additionalProperties))
    && (properties === undefined || isTypedProperties(properties))
    && (patternProperties === undefined || isTypedMap(patternProperties))
    && (items === undefined || isTypedSchema(items));
}

// An object is a filter only when it lists its properties: fast-json-stringify lets every field through
// an open one, and writes {} for one that has no description at all.
function isTypedObject(schema, isNamed) {
  const { properties, patternProperties, additionalProperties } = schema;

  if (!opensNothing(schema)) {
    return false;
  }

  return hasMapKeys(schema)
    ? isNamed && (isNonEmptyObject(properties) || isNonEmptyObject(patternProperties) || isObject(additionalProperties))
    : isNonEmptyObject(properties);
}

function hasTypedBranches(schema) {
  const lists = BRANCH_LIST_KEYWORDS
    .filter((keyword) => schema[keyword] !== undefined)
    .map((keyword) => schema[keyword]);
  const branches = BRANCH_KEYWORDS
    .filter((keyword) => schema[keyword] !== undefined)
    .map((keyword) => schema[keyword]);

  return lists.every((list) => isNonEmptyArray(list))
    && [...lists.flat(), ...branches].every((branch) => isTypedSchema(branch));
}

function hasBranchList(schema) {
  return BRANCH_LIST_KEYWORDS.some((keyword) => schema[keyword] !== undefined);
}

function isTypedByOwnKeywords(schema, isNamed) {
  const types = readSchemaTypes(schema);

  if (types.includes(ARRAY_TYPE) && !isTypedSchema(schema.items)) {
    return false;
  }

  if (types.includes(OBJECT_TYPE)) {
    return isTypedObject(schema, isNamed);
  }

  // No type and a constant is still a filter: the constant is what gets written. An enum is not: a value
  // under a schema that has no type is written as it is.
  return types.length > 0 || schema.const !== undefined;
}

// A $ref is never typed here: the hook cannot see what it points to, and what stands next to it is merged in.
// A list of branches writes the value in place of the schema that holds it, so that schema only must not open
// anything itself. Under "then" and "else" it still writes the value alone on one of the two roads.
function isTypedSchema(schema, isNamed = false) {
  if (!isObject(schema) || schema.$ref !== undefined || !hasTypedBranches(schema)) {
    return false;
  }

  return hasBranchList(schema)
    ? opensNothing(schema) && (isNamed || !hasMapKeys(schema))
    : isTypedByOwnKeywords(schema, isNamed);
}

function holdsMerge(schema) {
  return MERGE_KEYWORDS.some((keyword) => schema[keyword] !== undefined);
}

function listSubschemas(schema) {
  const {
    properties,
    patternProperties,
    additionalProperties,
    items,
  } = schema;

  return [
    ...Object.values(isObject(properties) ? properties : {}),
    ...Object.values(isObject(patternProperties) ? patternProperties : {}),
    additionalProperties,
    items,
    ...MERGE_KEYWORDS.flatMap((keyword) => schema[keyword] ?? []),
  ].filter((subschema) => isObject(subschema));
}

// In a merge the closed side answers "false" for every property only the other side names, and the serializer
// writes a value under the schema "false" as it is: a nested object goes out whole. So additionalProperties:
// false is refused on a schema that holds branches and on everything under it; "if" is never merged.
function closesMerge(schema, isMerged = false) {
  const isInMerge = isMerged || holdsMerge(schema);

  return (isInMerge && schema.additionalProperties === false)
    || listSubschemas(schema).some((subschema) => closesMerge(subschema, isInMerge));
}

function isFilter(data) {
  return isTypedSchema(data) && !closesMerge(data);
}

// Only from an envelope nothing is merged into: what a $ref or a branch brings there is merged into "data" too.
function readEnvelopeData(envelope) {
  const isMerged = !isObject(envelope) || envelope.$ref !== undefined || holdsMerge(envelope);

  return isMerged
    ? undefined
    : envelope.properties?.data;
}

// A media type whose answer the serializer writes as JSON, and the contract reads "data" from.
export function isJsonMediaType(mediaType) {
  return mediaType === MEDIA_TYPE.ANY || mediaType.toLowerCase().includes(JSON_MEDIA_FRAGMENT);
}

function findJsonMedia(content) {
  return Object.entries(content)
    .filter(([mediaType]) => isJsonMediaType(mediaType))
    .map(([, media]) => media);
}

// A response described by media type carries "data" only when it is JSON: a file or a stream has none.
export function hasTypedData(response) {
  if (!isObject(response) || !isObject(response.content)) {
    return isFilter(readEnvelopeData(response));
  }

  return isNonEmptyObject(response.content)
    && findJsonMedia(response.content).every((media) => isFilter(readEnvelopeData(media?.schema)));
}

function formatRoute({ method, url }) {
  return `Route ${[method].flat().join(',')} ${url}`;
}

function assertSecurity(routeOptions) {
  const { security } = routeOptions;

  if (!isObject(security) || !isBoolean(security.auth)) {
    throw new Error(`${formatRoute(routeOptions)} requires security: { auth: true } or, for a public route, security: { auth: false }`);
  }
}

// "default" alone does not count: reply.ok(), created() and list() look for the status they send or its class,
// never for "default".
function assertResponse(routeOptions) {
  const response = routeOptions.schema?.response;
  const codes = isObject(response)
    ? Object.keys(response)
    : [];
  const successCodes = codes.filter((code) => SUCCESS_CODE_REGEXP.test(code));

  if (!successCodes.length && !codes.some((code) => REDIRECT_CODE_REGEXP.test(code))) {
    throw new Error(`${formatRoute(routeOptions)} has no response schema for a 2xx or a 3xx status`);
  }

  const untypedCode = successCodes
    .filter((code) => code !== NO_CONTENT_CODE)
    .find((code) => !hasTypedData(response[code]));

  if (untypedCode !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has no typed "data" in the response schema of ${untypedCode}: every schema needs a "type", an object also "properties", an array "items"; $ref, {} and additionalProperties: true are not accepted, nor additionalProperties: false on or under anyOf, oneOf, allOf, then and else; a field of free JSON is declared with json(), and json() and a map of keys (patternProperties, a typed additionalProperties) are taken only as the value of a named field`);
  }
}

// As find-my-way closes the regexp of a parameter: at the parenthesis that balances its own, past what a backslash escapes.
function skipParameterRegexp(path, start) {
  if (path[start] !== PARAMETER_REGEXP_OPEN) {
    return start;
  }

  let depth = 1;
  let index = start + 1;

  while (depth > 0 && index < path.length) {
    if (path[index] === REGEXP_ESCAPE) {
      index += 2;
    } else {
      depth += PARENTHESIS_DEPTHS[path[index]] ?? 0;
      index += 1;
    }
  }

  return Math.min(index, path.length);
}

function readPathParameters(url) {
  const path = url.replace(OPTIONAL_PARAMETER_REGEXP, OPTIONAL_PARAMETER_REPLACEMENT);
  const names = [];

  PARAMETER_REGEXP.lastIndex = 0;

  let match = PARAMETER_REGEXP.exec(path);

  while (match !== null) {
    names.push(match[1]);
    PARAMETER_REGEXP.lastIndex = skipParameterRegexp(path, PARAMETER_REGEXP.lastIndex);
    match = PARAMETER_REGEXP.exec(path);
  }

  return names;
}

// Without a field in the params schema any text reaches the handler: a malformed id fails there, a 500 with an alert in
// place of the 404 the validator answers.
function assertPathParameters(routeOptions) {
  const properties = routeOptions.schema?.params?.properties;
  const undeclared = readPathParameters(routeOptions.url).find((name) => !isObject(properties) || !Object.hasOwn(properties, name));

  if (undeclared !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has the path parameter "${undeclared}", which the properties of its params schema do not name: declare it, such as by .params() of createSchema(), so that a malformed value is a 404 and never reaches the handler`);
  }
}

export function assertRouteContract(routeOptions) {
  if (!isObject(routeOptions) || !isString(routeOptions.url)) {
    throw new TypeError('assertRouteContract(routeOptions) requires the options of a route, with its url');
  }

  assertSecurity(routeOptions);

  if (routeOptions.websocket !== true) {
    assertResponse(routeOptions);
  }

  assertPathParameters(routeOptions);
}

function readPartSchemas(part) {
  return isObject(part?.content)
    ? Object.values(part.content).map((media) => media?.schema)
    : [part];
}

// Fastify hands the rejection of an asynchronous validator to the error handler as it is: the list of errors
// is not an array there, is never cut, and the request is answered as a bad one without validation[].
// By truthiness, as AJV reads the keyword.
function assertSynchronous(routeOptions) {
  const asyncPart = REQUEST_PARTS.find((part) => readPartSchemas(routeOptions.schema[part]).some((schema) => Boolean(schema?.$async)));

  if (asyncPart !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has an asynchronous schema ($async) in "${asyncPart}": validate what needs I/O in the handler`);
  }
}

// A segment of the path is the keyword propertyNames, not a field of that name, when no map keyword precedes it.
function isUnderPropertyNames(path) {
  return path.some((segment, index) => segment === PROPERTY_NAMES_KEYWORD && !SUBSCHEMA_MAP_KEYWORDS.includes(path[index - 1]));
}

function readHeaderNames(schema, path) {
  const dependencies = isObject(schema.dependencies)
    ? schema.dependencies
    : {};
  const values = isUnderPropertyNames(path)
    ? [schema.const, ...(isArray(schema.enum) ? schema.enum : [])]
    : [];

  return [
    ...Object.keys(isObject(schema.properties) ? schema.properties : {}),
    ...(isArray(schema.required) ? schema.required : []),
    ...Object.keys(dependencies),
    ...Object.values(dependencies).filter((names) => isArray(names)).flat(),
    ...values,
  ];
}

// Node gives every header name in lower case. Fastify lowers the names of a headers schema only for its own
// compiler: with the compiler of the app "X-Page" would never match, and a required one would refuse every request.
function assertHeaderNames(headers) {
  mapSchema(headers, (schema, path) => {
    const name = readHeaderNames(schema, path).find((value) => isString(value) && value !== value.toLowerCase());

    if (name !== undefined) {
      throw new TypeError(`"headers" ${formatSchemaPointer(path)} names the header "${name}": write it in lower case, "${name.toLowerCase()}", as Node gives it`);
    }

    return schema;
  });

  return true;
}

function readBodyMediaTypes(routeSchema) {
  const content = routeSchema.body?.content;

  return isObject(content)
    ? Object.keys(content)
    : [];
}

// Fastify looks a validator of a body in the content form up by the media type of the request, lower case and
// without parameters: under any other key it never runs.
function assertBodyMediaTypes(routeSchema) {
  const mediaType = readBodyMediaTypes(routeSchema).find((key) => toMimeEssence(key) !== key);

  if (mediaType !== undefined) {
    throw new TypeError(`"body" names the media type "${mediaType}": write it as Fastify matches it, in lower case and without parameters`);
  }

  return true;
}

function prepareRouteSchema(routeOptions) {
  try {
    assertHeaderNames(routeOptions.schema.headers);
    assertBodyMediaTypes(routeOptions.schema);

    return guardRouteSchema(gateRouteSchema(routeOptions.schema));
  } catch (error) {
    throw new Error(`${formatRoute(routeOptions)}: ${error.message}`, { cause: error });
  }
}

// A body in the content form is validated only under a media type it names: another one Fastify parses
// (application/json, text/plain) and a request without a body would reach the handler unchecked.
function guardBodyMediaTypes(routeOptions) {
  const mediaTypes = readBodyMediaTypes(routeOptions.schema);

  if (!mediaTypes.length) {
    return false;
  }

  async function refuseUndeclaredMediaType(request) {
    if (!mediaTypes.includes(request.mediaType)) {
      throw new AppError(ERROR_CODE.UNSUPPORTED_MEDIA_TYPE_ERROR);
    }

    return true;
  }

  routeOptions.preValidation = [refuseUndeclaredMediaType, ...[routeOptions.preValidation ?? []].flat()];

  return true;
}

function assertScopes(fastify, routeOptions) {
  const { auth, scopes } = routeOptions.security;

  if (auth !== true) {
    throw new Error(`${formatRoute(routeOptions)} has security.scopes without auth: true: scopes are those of a signed-in user`);
  }

  try {
    assertScopeRequirement(scopes, 'security.scopes');
  } catch (error) {
    throw new Error(`${formatRoute(routeOptions)}: ${error.message}`, { cause: error });
  }

  if (fastify?.hasRequestDecorator(SCOPES_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.scopes and is out of reach of the guard plugin, which guards what is declared after it, in scopes opened after it`);
  }
}

function assertSecurityKeys(routeOptions) {
  const unknown = findUnknownKey(routeOptions.security, SECURITY_KEYS);

  if (unknown !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} names security.${unknown}, which no guard reads: security takes ${SECURITY_KEYS.join(', ')}`);
  }
}

// The limiter reads config.rateLimit, which its plugin writes from security.rateLimit: one written by hand would skip the
// checks of the form, and a route would carry two limits that disagree.
function assertOwnLimit(routeOptions) {
  if (routeOptions.config?.rateLimit !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} names config.rateLimit: declare the limit of a route as security.rateLimit`);
  }
}

function assertRateLimit(fastify, routeOptions) {
  if (routeOptions.security.rateLimit === undefined) {
    return false;
  }

  try {
    assertRouteLimit(routeOptions.security.rateLimit);
  } catch (error) {
    throw new Error(`${formatRoute(routeOptions)}: ${error.message}`, { cause: error });
  }

  if (fastify?.hasRequestDecorator(RATE_LIMIT_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.rateLimit and is out of reach of the rate-limit plugin, which limits what is declared after it, in scopes opened after it`);
  }

  return true;
}

// A limit keyed by the body counts in preValidation, once the body is read: what runs before it would go uncounted. So the
// route reads no token and no captcha, takes no files, and reads no more than the app does before it counts.
function assertBodyKey(fastify, routeOptions) {
  const { auth, captcha, rateLimit } = routeOptions.security;

  if (!isObject(rateLimit) || rateLimit.bodyKey === undefined) {
    return false;
  }

  if (auth !== false || captcha !== undefined || routeOptions.files !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has security.rateLimit.bodyKey, which counts once the body is read: it takes auth: false, no captcha and no "files", whose checks would come before the count`);
  }

  if (![routeOptions.method].flat().every((method) => MUTATING_METHODS.includes(method))) {
    throw new Error(`${formatRoute(routeOptions)} has security.rateLimit.bodyKey and a method that may carry no body: the key is read from the body of ${MUTATING_METHODS.join(', ')}`);
  }

  if (fastify !== undefined && routeOptions.bodyLimit > fastify.initialConfig.bodyLimit) {
    throw new Error(`${formatRoute(routeOptions)} has security.rateLimit.bodyKey and a bodyLimit above that of the app: a body is read whole before it is counted`);
  }

  return true;
}

// A token is spent by its first check: a request a browser or a proxy may send again, and the HEAD twin of a GET, would
// be refused the second time. Every check spends the Google quota of the key, which only a limit bounds.
function assertCaptcha(fastify, routeOptions) {
  const { captcha, rateLimit } = routeOptions.security;

  if (captcha === undefined) {
    return false;
  }

  try {
    assertCaptchaAction(captcha);
  } catch (error) {
    throw new Error(`${formatRoute(routeOptions)}: ${error.message}`, { cause: error });
  }

  if (![routeOptions.method].flat().every((method) => MUTATING_METHODS.includes(method))) {
    throw new Error(`${formatRoute(routeOptions)} has security.captcha and a method that may be sent again: a token is good for one check, so a captcha guards ${MUTATING_METHODS.join(', ')}`);
  }

  if (rateLimit === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.captcha and security.rateLimit: false: every check spends the Google quota of the key, which only a limit bounds`);
  }

  if (fastify?.hasRequestDecorator(CAPTCHA_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.captcha and is out of reach of the captcha plugin, which guards what is declared after it, in scopes opened after it`);
  }

  return true;
}

// The key and the answer it keeps belong to the user of the token. A form sends its files again with every retry, under
// new storage keys, so its retry would never match. Every kept answer stays in the main Redis, which evicts nothing.
function assertIdempotency(fastify, routeOptions) {
  const { idempotency, auth, rateLimit } = routeOptions.security;

  if (idempotency === undefined) {
    return false;
  }

  if (idempotency !== true) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency other than true, the one form it takes`);
  }

  if (auth !== true) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency without auth: true: a key and the answer it keeps belong to a signed-in user`);
  }

  if (![routeOptions.method].flat().every((method) => MUTATING_METHODS.includes(method))) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency and a method that changes nothing: the guard takes ${MUTATING_METHODS.join(', ')}`);
  }

  if (routeOptions.files !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency and "files": a form sends its files again with every retry, so a retry never matches`);
  }

  if (rateLimit === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency and security.rateLimit: false: every kept answer stays in the main Redis for config.idempotency.ttl, and only a limit bounds how many a user leaves there`);
  }

  if (fastify?.hasRequestDecorator(IDEMPOTENCY_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has security.idempotency and is out of reach of the idempotency plugin, which guards what is declared after it, in scopes opened after it`);
  }

  return true;
}

// A key acts by its scopes alone and never as the person: a route without scopes would let it do whatever its user does.
// No browser sends one, so no captcha, and a socket is kept by the session a key has none of.
function assertApiKey(routeOptions) {
  const {
    apiKey,
    auth,
    scopes,
    captcha,
  } = routeOptions.security;

  if (apiKey === undefined) {
    return false;
  }

  if (apiKey !== true) {
    throw new Error(`${formatRoute(routeOptions)} has security.apiKey other than true, the one form it takes`);
  }

  if (auth !== true || scopes === undefined) {
    throw new Error(`${formatRoute(routeOptions)} has security.apiKey without auth: true and scopes: a key acts by its scopes alone`);
  }

  if (captcha !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has security.apiKey and security.captcha: no page sends a key, and none could solve a captcha for it`);
  }

  if (routeOptions.websocket === true) {
    throw new Error(`${formatRoute(routeOptions)} has security.apiKey and websocket: true: the hub keeps a socket by its session, which a key has none of`);
  }

  return true;
}

// The origin check reads the copy its plugin makes of security.crossSiteOrigins: one written by hand would skip this check.
function assertOwnOrigins(routeOptions) {
  if (routeOptions.config?.[CROSS_SITE_ORIGINS_CONFIG] !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} names config.${CROSS_SITE_ORIGINS_CONFIG}: declare the origins of other sites a route takes as security.crossSiteOrigins`);
  }
}

// The page of another site may post to a route that reads no session, such as the form a provider answers with: a route
// that reads one would act for the user of the browser on a request another site made.
function assertCrossSiteOrigins(routeOptions) {
  const { crossSiteOrigins, auth } = routeOptions.security;

  if (crossSiteOrigins === undefined) {
    return false;
  }

  const isList = isNonEmptyArray(crossSiteOrigins)
    && crossSiteOrigins.every((origin) => isSerializedOrigin(origin) && isSecureWebUrl(origin))
    && new Set(crossSiteOrigins).size === crossSiteOrigins.length;

  if (!isList) {
    throw new Error(`${formatRoute(routeOptions)} has security.crossSiteOrigins other than a list of distinct origins over https, http only on a loopback host, as a browser writes them in Origin`);
  }

  if (auth !== false) {
    throw new Error(`${formatRoute(routeOptions)} has security.crossSiteOrigins without auth: false: another site would act for the user of the browser`);
  }

  if (![routeOptions.method].flat().every((method) => MUTATING_METHODS.includes(method))) {
    throw new Error(`${formatRoute(routeOptions)} has security.crossSiteOrigins and a method the origin check never refuses: it takes ${MUTATING_METHODS.join(', ')}`);
  }

  return true;
}

// A guard is put on the routes declared after its plugin, in scopes opened after it: any other would be open to anyone.
// The form is checked for every route that has security, also outside the prefixes: auth: 'true' would let anyone in.
function assertGuard(fastify, routeOptions) {
  assertOwnLimit(routeOptions);
  assertOwnOrigins(routeOptions);

  if (routeOptions.security !== undefined) {
    assertSecurity(routeOptions);
    assertSecurityKeys(routeOptions);
    assertRateLimit(fastify, routeOptions);
    assertBodyKey(fastify, routeOptions);
    assertCaptcha(fastify, routeOptions);
    assertIdempotency(fastify, routeOptions);
    assertApiKey(routeOptions);
    assertCrossSiteOrigins(routeOptions);
  }

  if (routeOptions.security?.auth === true && fastify?.hasRequestDecorator(AUTH_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has security: { auth: true } and is out of reach of the auth plugin, which guards what is declared after it, in scopes opened after it`);
  }

  if (routeOptions.security?.scopes !== undefined) {
    assertScopes(fastify, routeOptions);
  }
}

// The plugin makes a socket route of any truthy websocket, and of a route with wsHandler whatever its websocket.
function assertSocketForm(routeOptions) {
  const { websocket, wsHandler, handler } = routeOptions;
  const isSocketHandler = handler?.[SOCKET_HANDLER] === true;

  if (wsHandler !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} names wsHandler, which skips defineSocket(): declare a socket route with websocket: true and the handler of defineSocket()`);
  }

  if (websocket !== undefined && websocket !== true) {
    throw new Error(`${formatRoute(routeOptions)} has websocket other than true, the one form it takes`);
  }

  if (websocket === true && !isSocketHandler) {
    throw new Error(`${formatRoute(routeOptions)} has websocket: true and a handler defineSocket() did not build: the plugin would hand it a raw socket, outside the limits, the session checks and the hub of the kit`);
  }

  if (websocket !== true && isSocketHandler) {
    throw new Error(`${formatRoute(routeOptions)} has a handler of defineSocket() without websocket: true: Fastify would call it with (request, reply)`);
  }

  return true;
}

// No method check: the plugin refuses all but GET, and a rule of GET alone would refuse the HEAD twin, which keeps
// websocket: true.
function assertSocketRoute(fastify, routeOptions) {
  assertSocketForm(routeOptions);

  if (routeOptions.websocket !== true) {
    return false;
  }

  const { auth, rateLimit } = routeOptions.security ?? {};
  const part = SOCKET_REFUSED_PARTS.find((name) => routeOptions.schema?.[name] !== undefined);

  if (auth !== true) {
    throw new Error(`${formatRoute(routeOptions)} has websocket: true without auth: true: the hub keeps a socket by its user and session`);
  }

  if (!isObject(rateLimit)) {
    throw new Error(`${formatRoute(routeOptions)} has websocket: true without a limit of its own in security.rateLimit: the tier would count a loop of reconnects against the rest of the API, and false would count nothing; config.rateLimit.routes.stream fits`);
  }

  if (part !== undefined) {
    throw new Error(`${formatRoute(routeOptions)} has websocket: true and a "${part}" schema: an upgrade has no body and answers no JSON, and defineSocket() checks and filters each message by schemas of its own`);
  }

  if (fastify?.hasRequestDecorator(SOCKET_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has websocket: true and is out of reach of the websocket plugin, which serves the sockets of what is declared after it, in scopes opened after it`);
  }

  return true;
}

// Plugins push hooks of their own into the lists of a route (compress, the limiter): a list its author shares between
// routes would collect those of every route, and a frozen one would fail the start. Each route gets lists of its own.
function copyRouteHooks(routeOptions) {
  ROUTE_HOOK_NAMES
    .filter((name) => routeOptions[name] !== undefined)
    .forEach((name) => {
      routeOptions[name] = [routeOptions[name]].flat();
    });

  return true;
}

function assertFileMethods(routeOptions) {
  if (![routeOptions.method].flat().every((method) => FILE_METHODS.includes(method))) {
    throw new Error(`${formatRoute(routeOptions)} has "files" and a method no form is sent with: files come with ${FILE_METHODS.join(', ')}`);
  }
}

function readRouteFiles(routeOptions, upload) {
  const schema = routeOptions.schema ?? {};

  try {
    const options = readFileOptions(routeOptions.files, upload);

    return {
      options,
      schema: withFileFields(schema, options),
      source: withFileFields(schema, options, { isDocumented: true }),
    };
  } catch (error) {
    throw new Error(`${formatRoute(routeOptions)}: ${error.message}`, { cause: error });
  }
}

// The multipart plugin reads the files by the options in the config of the route. What checks a body after this sees the
// one with the file fields as any other.
function expandFiles(fastify, routeOptions, upload) {
  if (routeOptions.files === undefined) {
    return null;
  }

  assertFileMethods(routeOptions);

  const { options, schema, source } = readRouteFiles(routeOptions, upload);

  if (fastify?.hasRequestDecorator(FILES_DECORATOR) === false) {
    throw new Error(`${formatRoute(routeOptions)} has "files" and is out of reach of the multipart plugin, which reads the files of what is declared after it, in scopes opened after it`);
  }

  routeOptions.config = { ...routeOptions.config, [FILE_OPTIONS]: options };
  routeOptions.schema = schema;

  return source;
}

// The docs show the source, and the websocket plugin hides a socket route by a flag on the route schema alone.
function readSourceSchema(routeOptions, fileSource) {
  const source = fileSource ?? routeOptions.schema;

  return routeOptions.websocket === true
    ? { ...source, hide: true }
    : source;
}

// Synchronous: Fastify ignores the promise of an async onRoute hook, and the route would go live unchecked.
// The schema is replaced, never changed in place: the HEAD twin of a GET route gets the original options again.
export function createRouteHook({ apiPrefix, healthPrefix } = {}, { upload } = {}) {
  const prefixes = [apiPrefix, healthPrefix];

  if (!prefixes.every((prefix) => PREFIX_REGEXP.test(prefix))) {
    throw new TypeError('createRouteHook({ apiPrefix, healthPrefix }) requires prefixes like "/api": a leading slash and no trailing one');
  }

  function checkRoute(routeOptions) {
    copyRouteHooks(routeOptions);
    assertGuard(this, routeOptions);
    assertSocketRoute(this, routeOptions);

    const fileSource = expandFiles(this, routeOptions, upload);

    if (isObject(routeOptions.schema)) {
      const source = readSourceSchema(routeOptions, fileSource);

      assertSynchronous(routeOptions);
      routeOptions.schema = rememberSourceSchema(prepareRouteSchema(routeOptions), source);
      guardBodyMediaTypes(routeOptions);
    }

    if (prefixes.some((prefix) => isUnderPrefix(routeOptions.url, prefix))) {
      assertRouteContract(routeOptions);
    }
  }

  return checkRoute;
}
