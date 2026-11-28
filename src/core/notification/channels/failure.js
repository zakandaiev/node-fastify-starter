// How a send failed, as the classify(error) of a channel tells it: "permanent" is a refusal of the recipient itself,
// the same message would be refused again; "refused" is a refusal of the app (its credentials, its address, its TLS),
// which a fix of the settings ends; "temporary" is anything else, and anything unknown.
export const CHANNEL_FAILURE = Object.freeze({
  PERMANENT: 'permanent',
  REFUSED: 'refused',
  TEMPORARY: 'temporary',
});
