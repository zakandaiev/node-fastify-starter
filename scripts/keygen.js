import { readArgs } from '#config/arg.js';
import { parseFcmServiceAccount, parseWebPushPrivateKey } from '#config/env.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { randomToken } from '#utils/random.js';
import { parseJsonObject } from '#utils/type.js';
import { createWebPushPrivateKey } from '#utils/web-push.js';
import { readFile } from 'node:fs/promises';

const KEY_BYTES = 48;
const ARG_NAMES = Object.freeze(['fcm', 'vapid']);
const LABEL = 'Keygen';
const FCM_VARIABLE = 'APP_PUSH_FCM_SERVICE_ACCOUNT';
const WEB_PUSH_VARIABLE = 'APP_PUSH_WEBPUSH_PRIVATE_KEY';
const UTF8 = 'utf8';

const EXIT_OK = 0;
const EXIT_FAILED = 1;

// The JSON goes in as JSON.stringify() writes it: the value is shorter, and the same whatever the spacing of the file.
async function encodeServiceAccount(path) {
  const account = parseJsonObject(await readFile(path, UTF8));
  const value = account === null
    ? null
    : encodeBase64Url(JSON.stringify(account));

  if (value === null || parseFcmServiceAccount(value) === null) {
    throw new Error(`${path} is not the JSON key of a Google service account: of type "service_account" with project_id, client_email and an RSA private_key`);
  }

  return `${FCM_VARIABLE}=${value}`;
}

// The public key is made from the private one as the app makes it, so that the line a frontend takes is the key the app
// signs with.
function createWebPushLines() {
  const { privateKey, publicKey } = parseWebPushPrivateKey(createWebPushPrivateKey());

  return [`${WEB_PUSH_VARIABLE}=${privateKey}`, publicKey];
}

async function readLines({ fcm, vapid = false }) {
  const lines = [
    ...(fcm === undefined ? [] : [await encodeServiceAccount(fcm)]),
    ...(vapid ? createWebPushLines() : []),
  ];

  return lines.length
    ? lines
    : [randomToken(KEY_BYTES)];
}

// A random secret, such as one for an APP_JWT_* variable; with --fcm=<key file>, the line of env that carries the key of
// the service account of Firebase Cloud Messaging; with --vapid, the line of env of a new private key of Web Push, and
// its public key on a line of its own.
export async function runKeygen({ args, print = console.log } = {}) {
  try {
    const lines = await readLines(readArgs(ARG_NAMES, args));

    lines.forEach((line) => print(line));

    return EXIT_OK;
  } catch (error) {
    print(`❌ ${LABEL} failed: ${error.message}`);

    return EXIT_FAILED;
  }
}

if (import.meta.main) {
  process.exitCode = await runKeygen();
}
