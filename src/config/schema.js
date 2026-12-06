// Static: the field factories read it when the schema modules load, before any config exists.
export const SCHEMA_LIMITS = Object.freeze({
  // A text field that names no length of its own; a field of a column passes the length of the column.
  textMaxLength: 255,

  // A filter of several values that comes as a list separated by commas, such as ?groupId=<id>,<id>.
  listMaxValues: 20,

  // The user agent of a session, as its column holds it: the browser inside an app sends a longer one.
  userAgentMaxLength: 255,

  // POST /log/error: the body of a report, and the raw length of each text of it that is cut afterwards.
  reportMaxLength: 64 * 1024,

  // The code a sign-in provider sends back to its callback is opaque to us, and some issue one of about a kilobyte.
  authorizationCodeMaxLength: 4096,

  // The initData of a Telegram Mini App: the user, the chat and the receiver with their names percent-encoded, and a
  // start parameter of up to 512 characters.
  initDataMaxLength: 8 * 1024,

  // A refresh token in a body: the JWT the app signs is about 330 characters.
  refreshTokenMaxLength: 1024,

  // The JSON a provider posts beside its code, such as the user of Apple with the name and the email of the first consent.
  formNameMaxLength: 4 * 1024,
});
