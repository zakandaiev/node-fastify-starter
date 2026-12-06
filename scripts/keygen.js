import { readArgs } from '#config/arg.js';
import { parseFcmServiceAccount, parseWebPushPrivateKey } from '#config/env.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { decodeSigningKey, JWT_ALGORITHM } from '#utils/jwt.js';
import { randomToken } from '#utils/random.js';
import { parseJsonObject } from '#utils/type.js';
import { createWebPushPrivateKey } from '#utils/web-push.js';
import { readFile } from 'node:fs/promises';
import nodePath from 'node:path';

const KEY_BYTES = 48;
const ARG_NAMES = Object.freeze(['fcm', 'vapid', 'apple']);
const LABEL = 'Keygen';
const FCM_VARIABLE = 'APP_PUSH_FCM_SERVICE_ACCOUNT';
const WEB_PUSH_VARIABLE = 'APP_PUSH_WEBPUSH_PRIVATE_KEY';
const APPLE_KEY_VARIABLE = 'APP_OAUTH_APPLE_PRIVATE_KEY';
const APPLE_KEY_ID_VARIABLE = 'APP_OAUTH_APPLE_KEY_ID';

// Apple names the file of a key it gives AuthKey_<id of the key>.p8.
const APPLE_KEY_FILE_REGEXP = /^AuthKey_([A-Z0-9]{10})\.p8$/;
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

// The .p8 key of Sign in with Apple goes in as base64url of its text, one line.
async function encodeAppleKey(path) {
  const value = encodeBase64Url(await readFile(path, UTF8));

  if (decodeSigningKey(value, JWT_ALGORITHM.ES256) === null) {
    throw new Error(`${path} is not the .p8 key of Sign in with Apple: a private key of P-256 in PEM`);
  }

  const [, keyId] = APPLE_KEY_FILE_REGEXP.exec(nodePath.basename(path)) ?? [];

  return keyId === undefined
    ? [`${APPLE_KEY_VARIABLE}=${value}`]
    : [`${APPLE_KEY_VARIABLE}=${value}`, `${APPLE_KEY_ID_VARIABLE}=${keyId}`];
}

async function readLines({ fcm, vapid = false, apple }) {
  const lines = [
    ...(fcm === undefined ? [] : [await encodeServiceAccount(fcm)]),
    ...(vapid ? createWebPushLines() : []),
    ...(apple === undefined ? [] : await encodeAppleKey(apple)),
  ];

  return lines.length
    ? lines
    : [randomToken(KEY_BYTES)];
}

// A random secret, such as one for an APP_JWT_* variable, or the lines of env of each key option: --fcm=<key file> of a
// service account of FCM, --vapid of a new key of Web Push with its public key, --apple=<.p8 file> of Sign in with Apple.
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
