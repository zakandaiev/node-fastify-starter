// Static: the field factories read it when the schema modules load, before any config exists.
export const SCHEMA_LIMITS = Object.freeze({
  // A field of a column passes the length of the column, not this one.
  textMaxLength: 255,

  listMaxValues: 20,

  // The user agent of a session, as its column holds it: the browser inside an app sends a longer one.
  userAgentMaxLength: 255,

  reportMaxLength: 64 * 1024,

  // The code a sign-in provider sends back to its callback is opaque to us, and some issue one of about a kilobyte.
  authorizationCodeMaxLength: 4096,

  // The user, the chat and the receiver with their names percent-encoded, and a start parameter of up to 512 characters.
  initDataMaxLength: 8 * 1024,

  // The JWT the app signs is about 330 characters.
  refreshTokenMaxLength: 1024,

  formNameMaxLength: 4 * 1024,
});
