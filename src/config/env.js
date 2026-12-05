import { resolvePath } from '#config/path.js';
import { decodeBase64Url } from '#utils/encoding.js';
import { isSigningKey, JWT_ALGORITHM } from '#utils/jwt.js';
import {
  isBlankString,
  isNonEmptyString,
  isString,
  parseJsonObject,
} from '#utils/type.js';
import { normalizePhone } from '#utils/string.js';
import { isCredentialScopePart, isS3Endpoint } from '#utils/sigv4.js';
import {
  isBaseUrl,
  isEmail,
  isNativeRedirectUri,
  isS3Bucket,
  isS3Region,
  isWebUrl,
} from '#utils/validate.js';
import { readWebPushPublicKey } from '#utils/web-push.js';
import Ajv from 'ajv';
import {
  accessSync,
  constants,
  readFileSync,
  statSync,
} from 'node:fs';
import nodePath from 'node:path';

// Module level, not inside initEnv(): tests and scripts that read env without calling it run in UTC too.
process.env.TZ = 'UTC';

const ENV_PREFIX = 'APP_';
const ENV_FILE = '.env';
const BYTE_ORDER_MARK = String.fromCharCode(0xFEFF);
const SECRET_MIN_LENGTH = 32;
const LIST_SEPARATOR = ',';
const ROOT_PATH = '/';

const HOST_REGEXP = /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;

// A sender name of an SMS: up to 11 Latin letters, digits and inner spaces, a letter among them, as networks take it.
const SMS_ALPHA_SENDER_REGEXP = /^(?=.*[A-Za-z])[A-Za-z0-9](?:[A-Za-z0-9 ]{0,9}[A-Za-z0-9])?$/;
const TWILIO_SERVICE_SID_REGEXP = /^MG[0-9a-f]{32}$/;
const INTEGER_REGEXP = /^[0-9]+$/;
const SWALLOWED_LINE_REGEXP = new RegExp(`^(export\\s+)?${ENV_PREFIX}[A-Z0-9_]*=`);

const SERVICE_ACCOUNT_TYPE = 'service_account';
const UTF8 = 'utf8';

export const MODE = Object.freeze({
  DEV: 'dev',
  PROD: 'prod',
});

function isPublicHost(value) {
  return HOST_REGEXP.test(value) && URL.canParse(`http://${value}`);
}

// The items of a list as env writes it, "anna@example.com, borys@example.com": a blank one, as after a trailing comma,
// is no item. The format of a variable and the config that reads it split it here alike.
export function readEnvList(value = '') {
  return value
    .split(LIST_SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean);
}

function isEmailList(value) {
  return readEnvList(value).every((item) => isEmail(item));
}

// An origin as a browser sends it in Origin, which a path, a query or a fragment would never match.
function isOrigin(value) {
  if (!isWebUrl(value)) {
    return false;
  }

  const url = new URL(value);

  return url.pathname === ROOT_PATH && url.search === '' && url.hash === '';
}

function isOriginList(value) {
  return readEnvList(value).every((item) => isOrigin(item));
}

function isNativeRedirectList(value) {
  return readEnvList(value).every((item) => isNativeRedirectUri(item));
}

export function isTwilioServiceSid(value) {
  return isString(value) && TWILIO_SERVICE_SID_REGEXP.test(value);
}

// A number of the account in E.164 exactly, a sender name, or a Messaging Service that picks the sender itself.
function isTwilioSender(value) {
  return normalizePhone(value, { isInternational: true }) === value
    || SMS_ALPHA_SENDER_REGEXP.test(value)
    || isTwilioServiceSid(value);
}

// The JSON key file of a Google service account, in base64url: one line, which a compose file takes as it is, where the
// line breaks of its PEM would not survive. private_key_id is the kid of the assertions the key signs, when it is there.
export function parseFcmServiceAccount(value) {
  const bytes = decodeBase64Url(value);
  const account = bytes === null
    ? null
    : parseJsonObject(bytes.toString(UTF8));

  if (account === null) {
    return null;
  }

  const {
    type,
    project_id: projectId,
    client_email: clientEmail,
    private_key_id: privateKeyId = null,
    private_key: privateKey,
  } = account;
  const isAccount = type === SERVICE_ACCOUNT_TYPE
    && isNonEmptyString(projectId)
    && isEmail(clientEmail)
    && (privateKeyId === null || isNonEmptyString(privateKeyId))
    && isString(privateKey)
    && isSigningKey(privateKey, JWT_ALGORITHM.RS256);

  return isAccount
    ? {
      projectId,
      clientEmail,
      privateKeyId,
      privateKey,
    }
    : null;
}

function isFcmServiceAccount(value) {
  return parseFcmServiceAccount(value) !== null;
}

// The private key alone is set, the 32 bytes of a P-256 scalar in base64url: the public key the browsers subscribe with
// is made from it, where a setting of its own could disagree with it.
export function parseWebPushPrivateKey(value) {
  const publicKey = readWebPushPublicKey(value);

  return publicKey === null
    ? null
    : { privateKey: value, publicKey };
}

function isWebPushPrivateKey(value) {
  return parseWebPushPrivateKey(value) !== null;
}

// A relative path is read from the working directory, as .env is, and so the database driver reads the file too.
function isReadableFile(value) {
  try {
    accessSync(value, constants.R_OK);

    return statSync(value).isFile();
  } catch {
    return false;
  }
}

const FORMATS = Object.freeze({
  // docker compose interpolates $ " \ in env files, base64url has none of them
  base64url: /^[A-Za-z0-9_-]+$/,
  'host[:port]': isPublicHost,
  email: isEmail,
  'email-list': isEmailList,
  'origin-list': isOriginList,
  'native-redirect-list': isNativeRedirectList,
  // A channel with an address fetch() refuses would only show itself as an alert that never came.
  url: isWebUrl,
  'telegram-bot-token': /^[0-9]+:[A-Za-z0-9_-]+$/,
  // The username of a bot without its "@": Telegram gives a bot 5 to 32 characters, ending with "bot".
  'telegram-bot-username': /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/,
  // The id of a group, negative, or the @name of a public channel.
  'telegram-chat-id': /^(?:-?[0-9]+|@[A-Za-z][A-Za-z0-9_]{4,31})$/,
  'twilio-account-sid': /^AC[0-9a-f]{32}$/,
  'twilio-auth-token': /^[0-9a-f]{32}$/,
  'twilio-sender': isTwilioSender,
  'sms-alpha-sender': SMS_ALPHA_SENDER_REGEXP,
  'base-url': isBaseUrl,
  's3-endpoint': isS3Endpoint,
  's3-region': isS3Region,
  's3-bucket': isS3Bucket,
  's3-access-key-id': isCredentialScopePart,
  'fcm-service-account': isFcmServiceAccount,
  'webpush-private-key': isWebPushPrivateKey,
  file: isReadableFile,
});

const FORMAT_MESSAGES = Object.freeze({
  file: 'must be the path of a file this process can read',
  'base-url': 'must be an http or https URL without credentials, whitespace, a control character, a query, a fragment, a backslash or a closing slash',
  's3-endpoint': 'must be an http or https URL without credentials, whitespace, a control character, a query, a fragment, a backslash or a closing slash, whose path holds escapes of UTF-8 only and no escaped "/"',
  'native-redirect-list': 'must be deep links separated by commas, each an https URL or a URL of a reverse-domain scheme such as com.example.app:/oauth, written as new URL() writes it, without credentials, a query or a fragment',
  's3-region': 'must be a region of lower-case letters, digits and inner hyphens, such as eu-central-1, us-east-1 or auto',
  's3-bucket': 'must be a bucket name of 3 to 63 lower-case letters, digits, dots and hyphens, a letter or a digit first and last, without ".." and not an IPv4 address',
  's3-access-key-id': 'must be an access key id of printable ASCII without spaces and without "/"',
  'fcm-service-account': 'must be the JSON key of a Google service account in base64url, of type "service_account" with project_id, client_email and an RSA private_key: "npm run keygen -- --fcm=<key file>" prints it',
  'webpush-private-key': 'must be a private key of P-256, its 32 bytes in base64url: "npm run keygen -- --vapid" prints one',
});

const TEXT = { type: 'string' };
const PORT = { type: 'integer', minimum: 1, maximum: 65535 };
const SIGNING_SECRET = { type: 'string', minLength: SECRET_MIN_LENGTH, format: 'base64url' };
const PUBLIC_HOST = { type: 'string', format: 'host[:port]' };
const WEB_URL = { type: 'string', format: 'url' };

export const ENV_SCHEMA = Object.freeze({
  type: 'object',
  required: [
    'APP_HOST',
    'APP_DATABASE_HOST',
    'APP_DATABASE_PORT',
    'APP_DATABASE_NAME',
    'APP_DATABASE_USER',
    'APP_DATABASE_PASSWORD',
    'APP_REDIS_HOST',
    'APP_REDIS_PORT',
    'APP_JWT_ACCESS_SECRET',
    'APP_JWT_REFRESH_SECRET',
  ],
  properties: {
    APP_MODE: { type: 'string', enum: Object.values(MODE), default: MODE.PROD },

    APP_NAME: TEXT,
    APP_NAME_FORMATTED: TEXT,
    APP_VERSION: TEXT,
    APP_AUTHOR: TEXT,
    APP_REPOSITORY: TEXT,
    APP_DESCRIPTION: TEXT,

    APP_PROTOCOL: { type: 'string', enum: ['http', 'https'], default: 'https' },
    APP_HOST: PUBLIC_HOST,
    APP_CORS_ORIGINS: { type: 'string', format: 'origin-list' },
    APP_HEALTH_PORT: PORT,

    APP_ADMIN_EMAILS: { type: 'string', format: 'email-list' },

    APP_DATABASE_HOST: TEXT,
    APP_DATABASE_PORT: PORT,
    APP_DATABASE_NAME: TEXT,
    APP_DATABASE_USER: TEXT,
    APP_DATABASE_PASSWORD: TEXT,
    APP_DATABASE_CA: { type: 'string', format: 'file' },

    APP_REDIS_HOST: TEXT,
    APP_REDIS_PORT: PORT,
    APP_REDIS_USER: TEXT,
    APP_REDIS_PASSWORD: TEXT,

    APP_CACHE_REDIS_HOST: TEXT,
    APP_CACHE_REDIS_PORT: PORT,
    APP_CACHE_REDIS_USER: TEXT,
    APP_CACHE_REDIS_PASSWORD: TEXT,

    APP_S3_ENDPOINT: { type: 'string', format: 's3-endpoint' },
    APP_S3_REGION: { type: 'string', format: 's3-region' },
    APP_S3_BUCKET: { type: 'string', format: 's3-bucket' },
    APP_S3_ACCESS_KEY_ID: { type: 'string', format: 's3-access-key-id' },
    APP_S3_SECRET_ACCESS_KEY: TEXT,

    APP_JWT_ACCESS_SECRET: SIGNING_SECRET,
    APP_JWT_ACCESS_SECRET_PREVIOUS: SIGNING_SECRET,
    APP_JWT_REFRESH_SECRET: SIGNING_SECRET,
    APP_JWT_REFRESH_SECRET_PREVIOUS: SIGNING_SECRET,

    APP_NATIVE_REDIRECT_URIS: { type: 'string', format: 'native-redirect-list' },

    APP_RECAPTCHA_SECRET: { type: 'string', format: 'base64url' },

    APP_SMTP_HOST: TEXT,
    APP_SMTP_PORT: PORT,
    APP_SMTP_USER: TEXT,
    APP_SMTP_PASSWORD: TEXT,
    APP_SMTP_FROM: { type: 'string', format: 'email' },

    APP_SMS_TWILIO_ACCOUNT_SID: { type: 'string', format: 'twilio-account-sid' },
    APP_SMS_TWILIO_AUTH_TOKEN: { type: 'string', format: 'twilio-auth-token' },
    APP_SMS_TWILIO_FROM: { type: 'string', format: 'twilio-sender' },
    APP_SMS_KYIVSTAR_CLIENT_ID: TEXT,
    APP_SMS_KYIVSTAR_CLIENT_SECRET: TEXT,
    APP_SMS_KYIVSTAR_FROM: { type: 'string', format: 'sms-alpha-sender' },
    APP_SMS_KYIVSTAR_API_URL: { type: 'string', format: 'base-url' },

    APP_TELEGRAM_BOT_TOKEN: { type: 'string', format: 'telegram-bot-token' },
    APP_TELEGRAM_BOT_USERNAME: { type: 'string', format: 'telegram-bot-username' },

    APP_PUSH_FCM_SERVICE_ACCOUNT: { type: 'string', format: 'fcm-service-account' },
    APP_PUSH_WEBPUSH_PRIVATE_KEY: { type: 'string', format: 'webpush-private-key' },

    APP_ALERT_TELEGRAM_BOT_TOKEN: { type: 'string', format: 'telegram-bot-token' },
    APP_ALERT_TELEGRAM_CHAT_ID: { type: 'string', format: 'telegram-chat-id' },
    APP_ALERT_WEBHOOK_URL: WEB_URL,
    APP_ALERT_SLACK_URL: WEB_URL,
    APP_ALERT_DISCORD_URL: WEB_URL,

    APP_LOG_API_KEY: TEXT,
  },
  // A setting of the cache Redis without its host would leave the cache in the main Redis without a word, half of the
  // settings of a channel would leave the channel off the same way, and those of S3 without its bucket would leave the
  // files on the disk of the app.
  dependencies: {
    APP_CACHE_REDIS_HOST: ['APP_CACHE_REDIS_PORT'],
    APP_CACHE_REDIS_PORT: ['APP_CACHE_REDIS_HOST'],
    APP_CACHE_REDIS_USER: ['APP_CACHE_REDIS_HOST'],
    APP_CACHE_REDIS_PASSWORD: ['APP_CACHE_REDIS_HOST'],
    APP_S3_BUCKET: ['APP_S3_ENDPOINT', 'APP_S3_REGION', 'APP_S3_ACCESS_KEY_ID', 'APP_S3_SECRET_ACCESS_KEY'],
    APP_S3_ENDPOINT: ['APP_S3_BUCKET'],
    APP_S3_REGION: ['APP_S3_BUCKET'],
    APP_S3_ACCESS_KEY_ID: ['APP_S3_BUCKET'],
    APP_S3_SECRET_ACCESS_KEY: ['APP_S3_BUCKET'],
    APP_SMTP_HOST: ['APP_SMTP_PORT', 'APP_SMTP_FROM'],
    APP_SMTP_PORT: ['APP_SMTP_HOST'],
    APP_SMTP_FROM: ['APP_SMTP_HOST'],
    APP_SMTP_USER: ['APP_SMTP_HOST', 'APP_SMTP_PASSWORD'],
    APP_SMTP_PASSWORD: ['APP_SMTP_USER'],
    APP_SMS_TWILIO_ACCOUNT_SID: ['APP_SMS_TWILIO_AUTH_TOKEN', 'APP_SMS_TWILIO_FROM'],
    APP_SMS_TWILIO_AUTH_TOKEN: ['APP_SMS_TWILIO_ACCOUNT_SID'],
    APP_SMS_TWILIO_FROM: ['APP_SMS_TWILIO_ACCOUNT_SID'],
    APP_SMS_KYIVSTAR_CLIENT_ID: ['APP_SMS_KYIVSTAR_CLIENT_SECRET', 'APP_SMS_KYIVSTAR_FROM'],
    APP_SMS_KYIVSTAR_CLIENT_SECRET: ['APP_SMS_KYIVSTAR_CLIENT_ID'],
    APP_SMS_KYIVSTAR_FROM: ['APP_SMS_KYIVSTAR_CLIENT_ID'],
    APP_SMS_KYIVSTAR_API_URL: ['APP_SMS_KYIVSTAR_CLIENT_ID'],
    APP_TELEGRAM_BOT_TOKEN: ['APP_TELEGRAM_BOT_USERNAME'],
    APP_TELEGRAM_BOT_USERNAME: ['APP_TELEGRAM_BOT_TOKEN'],
    APP_ALERT_TELEGRAM_BOT_TOKEN: ['APP_ALERT_TELEGRAM_CHAT_ID'],
    APP_ALERT_TELEGRAM_CHAT_ID: ['APP_ALERT_TELEGRAM_BOT_TOKEN'],
  },
});

const validate = new Ajv({
  allErrors: true,
  coerceTypes: true,
  useDefaults: true,
  formats: FORMATS,
}).compile(ENV_SCHEMA);

function getVariableName(error) {
  return error.instancePath.slice(1);
}

function formatRequired(error) {
  return `${error.params.missingProperty} is required`;
}

function formatEnum(error) {
  return `${getVariableName(error)} must be one of: ${error.params.allowedValues.join(', ')}`;
}

function formatMinLength(error) {
  return `${getVariableName(error)} must be at least ${error.params.limit} characters long: generate it with "npm run keygen"`;
}

function formatDependency(error) {
  return `${error.params.missingProperty} is required when ${error.params.property} is set`;
}

function formatFormat(error) {
  return `${getVariableName(error)} ${FORMAT_MESSAGES[error.params.format] ?? error.message}`;
}

const ERROR_FORMATTERS = Object.freeze({
  required: formatRequired,
  enum: formatEnum,
  minLength: formatMinLength,
  dependencies: formatDependency,
  format: formatFormat,
});

function formatError(error) {
  const format = ERROR_FORMATTERS[error.keyword];

  return format
    ? format(error)
    : `${getVariableName(error)} ${error.message}`;
}

// The .env parser of Node reads "APP_A=<spaces>" as a value that continues on the next line:
// APP_A becomes "APP_B=..." and APP_B disappears without a word.
function findSwallowedLines(env) {
  return Object.entries(env)
    .filter(([, value]) => SWALLOWED_LINE_REGEXP.test(String(value)))
    .map(([key]) => `${key} swallowed the next line of ${ENV_FILE}: remove the whitespace after "${key}="`);
}

// AJV coerces "0x10", "1e3" and "Infinity" to numbers, and a non-finite one slips past minimum and maximum.
function findMalformedIntegers(env) {
  return Object.entries(ENV_SCHEMA.properties)
    .filter(([key, schema]) => schema.type === 'integer' && Object.hasOwn(env, key))
    .filter(([key]) => !INTEGER_REGEXP.test(String(env[key])))
    .map(([key]) => `${key} must be integer`);
}

// Runs before validate(): it coerces the values of env in place.
function findProblems(env) {
  const problems = [...findSwallowedLines(env), ...findMalformedIntegers(env)];

  return validate(env)
    ? problems
    : [...problems, ...validate.errors.map(formatError)];
}

function formatProblems(problems) {
  return [
    'Invalid environment variables:',
    ...[...new Set(problems)].map((problem) => `  - ${problem}`),
    `Set them in ${nodePath.resolve(ENV_FILE)} (see ${ENV_FILE}.example) or in the process environment.`,
  ].join('\n');
}

function formatName(name) {
  return name
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .replace(/(^\w|\s\w)/g, (letter) => letter.toUpperCase());
}

function readPackageDefaults() {
  const packageData = JSON.parse(readFileSync(resolvePath('package.json'), 'utf8'));

  return {
    APP_NAME: packageData.name,
    APP_NAME_FORMATTED: formatName(packageData.name ?? ''),
    APP_VERSION: packageData.version,
    APP_AUTHOR: packageData.author?.name ?? packageData.author,
    APP_REPOSITORY: packageData.repository?.url ?? packageData.repository,
    APP_DESCRIPTION: packageData.description,
  };
}

function filterEntries(source, isMatch) {
  return Object.fromEntries(Object.entries(source).filter(isMatch));
}

function isSet([, value]) {
  return value !== undefined && !isBlankString(String(value));
}

function loadEnvFile() {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  // With a byte order mark the first key is read as "<BOM>APP_...": the variable looks unset.
  if (Object.keys(process.env).some((key) => key.startsWith(BYTE_ORDER_MARK))) {
    throw new Error(`${nodePath.resolve(ENV_FILE)} starts with a UTF-8 byte order mark: save it as UTF-8 without BOM`);
  }
}

export function readEnv() {
  loadEnvFile();

  return filterEntries(process.env, ([key]) => key.startsWith(ENV_PREFIX));
}

export function readSystemEnv() {
  return filterEntries(process.env, ([key]) => !key.startsWith(ENV_PREFIX));
}

export function isCi() {
  return Boolean(process.env.CI) && !['false', '0'].includes(process.env.CI);
}

export function parseEnv(values) {
  const env = {
    ...filterEntries(readPackageDefaults(), isSet),
    ...filterEntries(values, isSet),
  };
  const problems = findProblems(env);

  if (problems.length) {
    throw new Error(formatProblems(problems));
  }

  return Object.freeze(env);
}

export function initEnv() {
  return parseEnv(readEnv());
}
