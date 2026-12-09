import fastifyCookie from '@fastify/cookie';
import fp from 'fastify-plugin';

// No hook: readCookie() of #utils/header.js reads one cookie. Without the hook a cookie set in an onSend hook, on a
// reply that has none yet, is not written.
async function useCookie(fastify) {
  await fastify.register(fastifyCookie, { hook: false });
}

export default fp(useCookie, { name: 'cookie' });
