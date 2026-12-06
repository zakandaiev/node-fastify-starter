import { MEDIA_TYPE } from '#enums/media-type.js';
import { parseFormText } from '#utils/encoding.js';

// Where the text of a form waits for a route that checks a signature over it, as sent.
export const RAW_BODY = 'rawBody';

function parseForm(request, body, done) {
  done(null, parseFormText(body));
}

function parseKeptForm(request, body, done) {
  request[RAW_BODY] = body;
  done(null, parseFormText(body));
}

// For the scope of the routes that take a form, and no other: a parser of the whole app would let a page of any site
// POST to any route without a preflight.
export function useFormParser(fastify, { isRawKept = false } = {}) {
  if (isRawKept) {
    fastify.decorateRequest(RAW_BODY, null);
  }

  fastify.addContentTypeParser(MEDIA_TYPE.FORM_URLENCODED, { parseAs: 'string' }, isRawKept
    ? parseKeptForm
    : parseForm);

  return fastify;
}

// A built schema whose body comes under one media type: another one is a 415, and a form is coerced as a query is.
export function withBodyMediaType(schema, mediaType) {
  return { ...schema, body: { content: { [mediaType]: { schema: schema.body } } } };
}
