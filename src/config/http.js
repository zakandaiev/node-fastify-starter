export function createHttpConfig() {
  return Object.freeze({
    timeout: '5s',

    maxResponseBytes: 1024 * 1024,

    errorBodyMaxLength: 512,

    // A value of the query this short is a page, a language or a limit, not a key: masked in the address,
    // it is left in the body of a refusal, where every "2" or "en" would be masked with it.
    echoMinLength: 8,

    external: Object.freeze({
      timeout: '10s',
      maxBytes: 5 * 1024 * 1024,
      maxRedirects: 3,

      // As CIDR.
      allowedPrivateNetworks: Object.freeze([]),
    }),
  });
}
