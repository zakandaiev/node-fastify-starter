import { HTTP_METHOD } from '#enums/http-method.js';
import { convertStringToWholeSeconds } from '#utils/date.js';
import fastifyCors from '@fastify/cors';
import fp from 'fastify-plugin';

const ALLOWED_METHODS = Object.freeze(Object.values(HTTP_METHOD));

// A list even of one: the Origin of a request is echoed only when the list has it, with "Vary: Origin" for the caches
// between.
async function useCors(fastify) {
  const { allowedOrigins, exposedHeaders, preflightMaxAge } = fastify.config.cors;

  await fastify.register(fastifyCors, {
    origin: allowedOrigins,
    credentials: true,
    methods: ALLOWED_METHODS,
    exposedHeaders,
    maxAge: convertStringToWholeSeconds(preflightMaxAge),
    // An OPTIONS without the headers of a preflight gets the 204 of any other, not a 400 in text/plain of the plugin.
    strictPreflight: false,
  });
}

export default fp(useCors, { name: 'cors' });
