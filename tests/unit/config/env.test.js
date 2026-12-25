import {
  ENV_SCHEMA,
  isCi,
  isTwilioServiceSid,
  parseEnv,
  parseFcmServiceAccount,
  parseWebPushPrivateKey,
  readEnvList,
} from '#config/env.js';
import { resolvePath } from '#config/path.js';
import packageData from '#root/package.json' with { type: 'json' };
import { TELEGRAM_TEST_ENV } from '#root/tests/helper/alert.js';
import { CAPTCHA_TEST_ENV } from '#root/tests/helper/captcha.js';
import { TEST_ENV, createTestEnv } from '#root/tests/helper/config.js';
import { createWorkDir, runNode } from '#root/tests/helper/process.js';
import {
  FCM_SERVICE_ACCOUNT,
  FCM_TEST_ENV,
  toServiceAccountEnvValue,
  WEB_PUSH_KEYS,
  WEB_PUSH_TEST_ENV,
} from '#root/tests/helper/push.js';
import { KYIVSTAR_TEST_ENV, SMS_TEST_ENV, TWILIO_TEST_ENV } from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { createCertificate } from '#root/tests/helper/tls.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { EMAIL_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import { describe, test } from 'node:test';

const PRINT_ENV = 'tests/fixture/print-env.js';
const SECRET = 'a'.repeat(32);
const TOO_SHORT = 'must be at least 32 characters long: generate it with "npm run keygen"';

const CA_KEY = 'APP_DATABASE_CA';
const CA_FILE_NAME = 'ca.pem';
const NO_CA_FILE = `${CA_KEY} must be the path of a file this process can read`;

const BOT_TOKEN_KEY = 'APP_ALERT_TELEGRAM_BOT_TOKEN';
const CHAT_ID_KEY = 'APP_ALERT_TELEGRAM_CHAT_ID';
const ALERT_URL_KEYS = ['APP_ALERT_WEBHOOK_URL', 'APP_ALERT_SLACK_URL', 'APP_ALERT_DISCORD_URL'];

const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: 'smtp.example.com',
  APP_SMTP_PORT: '587',
  APP_SMTP_FROM: 'info@example.com',
});
const SMTP_CREDENTIALS_ENV = Object.freeze({ APP_SMTP_USER: 'mailer', APP_SMTP_PASSWORD: 'mailer-password' });

const TWILIO_SID_KEY = 'APP_SMS_TWILIO_ACCOUNT_SID';
const TWILIO_TOKEN_KEY = 'APP_SMS_TWILIO_AUTH_TOKEN';
const TWILIO_FROM_KEY = 'APP_SMS_TWILIO_FROM';
const KYIVSTAR_ID_KEY = 'APP_SMS_KYIVSTAR_CLIENT_ID';
const KYIVSTAR_SECRET_KEY = 'APP_SMS_KYIVSTAR_CLIENT_SECRET';
const KYIVSTAR_FROM_KEY = 'APP_SMS_KYIVSTAR_FROM';
const KYIVSTAR_URL_KEY = 'APP_SMS_KYIVSTAR_API_URL';

const HEX_32 = '0123456789abcdef'.repeat(2);
const KYIVSTAR_SANDBOX_URL = 'https://api-gateway.kyivstar.ua/sandbox/rest/v1';

const TELEGRAM_TOKEN_KEY = 'APP_TELEGRAM_BOT_TOKEN';
const TELEGRAM_USERNAME_KEY = 'APP_TELEGRAM_BOT_USERNAME';

const RECAPTCHA_SECRET_KEY = 'APP_RECAPTCHA_SECRET';

const FCM_KEY = 'APP_PUSH_FCM_SERVICE_ACCOUNT';
const FCM_PROBLEM = 'must be the JSON key of a Google service account in base64url, of type "service_account" with project_id, client_email and an RSA private_key: "npm run keygen -- --fcm=<key file>" prints it';
const FCM_FIELDS = FCM_SERVICE_ACCOUNT.fields;

const FCM_KEY_LINE = FCM_FIELDS.private_key.split('\n')[1];

const WEB_PUSH_KEY = 'APP_PUSH_WEBPUSH_PRIVATE_KEY';
const WEB_PUSH_PROBLEM = 'must be a private key of P-256, its 32 bytes in base64url: "npm run keygen -- --vapid" prints one';

// RFC 8291, Appendix A: the key of the application server and its public point.
const RFC_8291_PRIVATE_KEY = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
const RFC_8291_PUBLIC_KEY = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';

const P256_ORDER = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex');

const EC_PRIVATE_KEY = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const NATIVE_KEY = 'APP_NATIVE_REDIRECT_URIS';
const NATIVE_FORMAT_PROBLEM = `  - ${NATIVE_KEY} must be deep links separated by commas, each an https URL or a URL of a reverse-domain scheme such as com.example.app:/oauth, written as new URL() writes it, without credentials, a query or a fragment`;

const BASE_URL_PROBLEM = 'must be an http or https URL without credentials, whitespace, a control character, a query, a fragment, a backslash or a closing slash';
const LINE_FEED = String.fromCharCode(10);

const S3_ENDPOINT_KEY = 'APP_S3_ENDPOINT';
const S3_REGION_KEY = 'APP_S3_REGION';
const S3_BUCKET_KEY = 'APP_S3_BUCKET';
const S3_ACCESS_KEY_ID_KEY = 'APP_S3_ACCESS_KEY_ID';
const S3_SECRET_KEY = 'APP_S3_SECRET_ACCESS_KEY';

const S3_ENDPOINT_PROBLEM = `${BASE_URL_PROBLEM}, whose path holds escapes of UTF-8 only and no escaped "/"`;
const S3_REGION_PROBLEM = 'must be a region of lower-case letters, digits and inner hyphens, such as eu-central-1, us-east-1 or auto';
const S3_BUCKET_PROBLEM = 'must be a bucket name of 3 to 63 lower-case letters, digits, dots and hyphens, a letter or a digit first and last, without ".." and not an IPv4 address';
const S3_ACCESS_KEY_ID_PROBLEM = 'must be an access key id of printable ASCII without spaces and without "/"';

// The example keys of the AWS documentation and the root user of a fresh MinIO.
const S3_ENV = Object.freeze({
  [S3_ENDPOINT_KEY]: 'https://s3.eu-central-1.amazonaws.com',
  [S3_REGION_KEY]: 'eu-central-1',
  [S3_BUCKET_KEY]: 'nfs-uploads',
  [S3_ACCESS_KEY_ID_KEY]: 'AKIAIOSFODNN7EXAMPLE',
  [S3_SECRET_KEY]: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
});
const S3_R2_ENV = Object.freeze({
  [S3_ENDPOINT_KEY]: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
  [S3_REGION_KEY]: 'auto',
  [S3_BUCKET_KEY]: 'nfs.uploads',
  [S3_ACCESS_KEY_ID_KEY]: 'fedcba9876543210fedcba9876543210',
  [S3_SECRET_KEY]: 'r2-secret-access-key',
});
const S3_MINIO_ENV = Object.freeze({
  [S3_ENDPOINT_KEY]: 'http://127.0.0.1:9000',
  [S3_REGION_KEY]: 'us-east-1',
  [S3_BUCKET_KEY]: 'a.b-c',
  [S3_ACCESS_KEY_ID_KEY]: 'minioadmin',
  [S3_SECRET_KEY]: 'minioadmin',
});

function getErrorLines(values) {
  try {
    parseEnv(values);
  } catch (error) {
    return error.message.split('\n');
  }

  return [];
}

function getProblems(values) {
  return getErrorLines({ ...TEST_ENV, ...values }).slice(1, -1);
}

function assertTaken(key, values, env = {}) {
  values.forEach((value) => assert.equal(parseEnv({ ...TEST_ENV, ...env, [key]: value })[key], value, `${key}=${value}`));
}

function assertRefused(key, problem, values, env = {}) {
  values.forEach((value) => {
    assert.ok(getErrorLines({ ...TEST_ENV, ...env, [key]: value }).includes(`  - ${key} ${problem}`), `${key}=${value}`);
  });
}

function assertFormatRefused(key, format, values, env = {}) {
  assertRefused(key, `must match format "${format}"`, values, env);
}

function describeDependency(key, setKey) {
  return `  - ${key} is required when ${setKey} is set`;
}

function describeForeignSite(siteHost, host) {
  return `  - APP_SITE_HOST "${siteHost}" shares no domain with APP_HOST "${host}" (an IP address shares none): a browser keeps the cookies of two sites apart. Serve the API on a subdomain of the domain of the frontend, or proxy /api from the frontend with APP_HOST naming its host and APP_SITE_HOST unset`;
}

function listRefusedServiceAccounts() {
  const value = FCM_TEST_ENV[FCM_KEY];
  const changes = [
    { type: 'authorized_user' },
    { type: null },
    { project_id: '' },
    { project_id: null },
    { client_email: 'fcm-sender' },
    { client_email: null },
    { private_key_id: '' },
    { private_key_id: 42 },
    { private_key: null },
    { private_key: FCM_SERVICE_ACCOUNT.publicKey },
    { private_key: EC_PRIVATE_KEY },
    { private_key: FCM_FIELDS.private_key.replaceAll('\n', '\\n') },
  ];

  return [
    `${value}=`,
    ` ${value}`,
    `${value.slice(0, 10)}\n${value.slice(10)}`,
    value.slice(0, -1),
    JSON.stringify(FCM_FIELDS),
    encodeBase64Url('not json'),
    encodeBase64Url('[]'),
    ...changes.map((change) => toServiceAccountEnvValue({ ...FCM_FIELDS, ...change })),
  ];
}

function listRefusedWebPushKeys() {
  const scalar = Buffer.from(RFC_8291_PRIVATE_KEY, 'base64url');

  return [
    encodeBase64Url(scalar.subarray(1)),
    encodeBase64Url(Buffer.concat([scalar, Buffer.of(1)])),
    `${RFC_8291_PRIVATE_KEY}=`,
    `${RFC_8291_PRIVATE_KEY.slice(0, -1)}x`,
    scalar.toString('base64'),
    encodeBase64Url(Buffer.alloc(32)),
    encodeBase64Url(P256_ORDER),
    RFC_8291_PUBLIC_KEY,
    `"${RFC_8291_PRIVATE_KEY}"`,
  ];
}

async function writeCaFile(directory) {
  const path = nodePath.join(directory, CA_FILE_NAME);

  await writeFile(path, createCertificate('db.example.test').cert);

  return path;
}

describe('parseEnv', () => {
  test('returns a frozen object with defaults and coerced types', () => {
    const env = parseEnv(TEST_ENV);

    assert.ok(Object.isFrozen(env));
    assert.equal(env.APP_MODE, 'prod');
    assert.equal(env.APP_PROTOCOL, 'https');
    assert.equal(env.APP_DATABASE_PORT, Number(TEST_ENV.APP_DATABASE_PORT));
    assert.equal(env.APP_REDIS_PORT, Number(TEST_ENV.APP_REDIS_PORT));
  });

  test('takes the app metadata from package.json', () => {
    const env = parseEnv(TEST_ENV);

    assert.equal(env.APP_NAME, packageData.name);
    assert.equal(env.APP_NAME_FORMATTED, 'Node Fastify Starter');
    assert.equal(env.APP_VERSION, packageData.version);
    assert.equal(env.APP_AUTHOR, packageData.author);
    assert.equal(env.APP_REPOSITORY, packageData.repository.url);
    assert.equal(env.APP_DESCRIPTION, packageData.description);
  });

  test('lets a variable override the metadata from package.json', () => {
    const env = parseEnv({ ...TEST_ENV, APP_VERSION: '9.9.9' });

    assert.equal(env.APP_VERSION, '9.9.9');
  });

  test('lists every missing required variable at once', () => {
    const lines = getErrorLines({});

    assert.equal(lines[0], 'Invalid environment variables:');
    assert.deepEqual(
      lines.slice(1, -1),
      ENV_SCHEMA.required.map((name) => `  - ${name} is required`),
    );
  });

  test('treats an empty or blank value as not set', () => {
    const lines = getErrorLines({ ...TEST_ENV, APP_HOST: '', APP_REDIS_HOST: '   ' });
    const env = parseEnv({ ...TEST_ENV, APP_MODE: '', APP_REDIS_PASSWORD: '' });

    assert.ok(lines.includes('  - APP_HOST is required'));
    assert.ok(lines.includes('  - APP_REDIS_HOST is required'));
    assert.equal(env.APP_MODE, 'prod');
    assert.equal(Object.hasOwn(env, 'APP_REDIS_PASSWORD'), false);
  });

  test('rejects a secret shorter than 32 characters and says how to make one', () => {
    const lines = getErrorLines({ ...TEST_ENV, APP_JWT_ACCESS_SECRET: 'a'.repeat(31) });

    assert.ok(lines.includes(`  - APP_JWT_ACCESS_SECRET ${TOO_SHORT}`));
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_JWT_ACCESS_SECRET: SECRET }), []);
  });

  test('rejects a secret with characters outside base64url', () => {
    const lines = getErrorLines({ ...TEST_ENV, APP_JWT_REFRESH_SECRET: `${SECRET}$` });

    assert.ok(lines.includes('  - APP_JWT_REFRESH_SECRET must match format "base64url"'));
  });

  test('checks the previous signing keys only when they are set', () => {
    const lines = getErrorLines({
      ...TEST_ENV,
      APP_JWT_ACCESS_SECRET_PREVIOUS: 'short',
      APP_JWT_REFRESH_SECRET_PREVIOUS: 'short',
    });

    assert.ok(lines.includes(`  - APP_JWT_ACCESS_SECRET_PREVIOUS ${TOO_SHORT}`));
    assert.ok(lines.includes(`  - APP_JWT_REFRESH_SECRET_PREVIOUS ${TOO_SHORT}`));
  });

  test('holds only signing keys to the length rule', () => {
    const env = parseEnv({
      ...TEST_ENV,
      APP_LOG_API_KEY: 'shared-key',
      APP_DATABASE_PASSWORD: 'root',
      APP_REDIS_PASSWORD: 'admin',
    });

    assert.equal(env.APP_LOG_API_KEY, 'shared-key');
    assert.equal(env.APP_DATABASE_PASSWORD, 'root');
  });

  test('reports a value that swallowed the next line of .env', () => {
    ['APP_REDIS_PASSWORD=admin', 'export APP_REDIS_PASSWORD=admin'].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, APP_REDIS_USER: value });

      assert.ok(lines.includes('  - APP_REDIS_USER swallowed the next line of .env: remove the whitespace after "APP_REDIS_USER="'));
    });

    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_REDIS_PASSWORD: 'TOKEN=abc', APP_LOG_API_KEY: 'QUJD=' }), []);
  });

  test('never prints a value in the error', () => {
    const secret = 'short-secret-value';
    const lines = getErrorLines({ ...TEST_ENV, APP_JWT_ACCESS_SECRET: secret, APP_DATABASE_PORT: 'not-a-port' });

    assert.equal(lines.join('\n').includes(secret), false);
    assert.equal(lines.join('\n').includes('not-a-port'), false);
  });

  test('rejects an unknown mode and protocol', () => {
    const lines = getErrorLines({ ...TEST_ENV, APP_MODE: 'test', APP_PROTOCOL: 'ftp' });

    assert.ok(lines.includes('  - APP_MODE must be one of: dev, prod'));
    assert.ok(lines.includes('  - APP_PROTOCOL must be one of: http, https'));
  });

  test('accepts a port only as a plain integer between 1 and 65535', () => {
    ['abc', '0x10', '1e3', '3307.0', '+80', '-1', 'Infinity', ' 3307'].forEach((value) => {
      assert.ok(getErrorLines({ ...TEST_ENV, APP_REDIS_PORT: value }).includes('  - APP_REDIS_PORT must be integer'), value);
    });

    assert.ok(getErrorLines({ ...TEST_ENV, APP_DATABASE_PORT: '0' }).includes('  - APP_DATABASE_PORT must be >= 1'));
    assert.ok(getErrorLines({ ...TEST_ENV, APP_DATABASE_PORT: '65536' }).includes('  - APP_DATABASE_PORT must be <= 65535'));
    assert.equal(parseEnv({ ...TEST_ENV, APP_HEALTH_PORT: '65535' }).APP_HEALTH_PORT, 65535);
    assert.equal(parseEnv({ ...TEST_ENV, APP_HEALTH_PORT: 8080 }).APP_HEALTH_PORT, 8080);
  });

  test('accepts a public host with an optional valid port', () => {
    ['example.com', 'localhost', '127.0.0.1:4173', 'example.com:65535'].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, APP_HOST: value }).APP_HOST, value);
    });

    ['https://example.com', 'example.com/api', 'example.com:65536', 'example.com:'].forEach((value) => {
      assert.ok(getErrorLines({ ...TEST_ENV, APP_HOST: value }).includes('  - APP_HOST must match format "host[:port]"'), value);
    });
  });

  test('takes APP_SITE_HOST on the site of APP_HOST: its parent, a subdomain of it, a sibling, or the same host on another port, in any case', () => {
    [
      ['api.app.test', 'app.test'],
      ['app.test', 'www.app.test'],
      ['api.app.test', 'www.app.test'],
      ['localhost:4173', 'localhost:5173'],
      ['127.0.0.1:4173', '127.0.0.1:5173'],
      ['app.test', 'WWW.App.Test:8443'],
    ].forEach(([host, siteHost]) => assertTaken('APP_SITE_HOST', [siteHost], { APP_HOST: host }));
  });

  test('refuses APP_SITE_HOST on another site than APP_HOST, two names under localhost, localhost beside 127.0.0.1 and a name a cookie Domain does not take among them, and names both as written', () => {
    [
      ['example.app', 'api.other.com'],
      ['app.localhost', 'api.localhost'],
      ['localhost:4173', '127.0.0.1:5173'],
      ['app.test', '.app.test'],
      ['api.-x-.test', 'www.-x-.test'],
    ].forEach(([host, siteHost]) => {
      assert.deepEqual(getProblems({ APP_HOST: host, APP_SITE_HOST: siteHost }), [describeForeignSite(siteHost, host)]);
    });
  });

  test('refuses in APP_SITE_HOST what APP_HOST refuses, by the format "host[:port]" alone: a scheme, a path, a query, a userinfo, a space', () => {
    const values = ['https://www.app.test', 'www.app.test/x', 'www.app.test?x=1', 'anna@www.app.test', 'www app.test'];

    ['APP_HOST', 'APP_SITE_HOST'].forEach((key) => {
      values.forEach((value) => {
        assert.deepEqual(getProblems({ [key]: value }), [`  - ${key} must match format "host[:port]"`], `${key}=${value}`);
      });
    });
  });

  test('takes the admin emails as addresses separated by commas, with blanks around them and a trailing comma', () => {
    ['anna@example.com', ' Anna@Example.com , borys@example.com ', 'anna@example.com,', 'anna@example.com,,borys@example.com', ' , '].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, APP_ADMIN_EMAILS: value }).APP_ADMIN_EMAILS, value, value);
    });
  });

  test('refuses an admin email list with an item that is no address, and does not print it', () => {
    const tooLong = `${'a'.repeat(EMAIL_MAX_LENGTH)}@example.com`;

    ['anna', 'anna@example.com;borys@example.com', 'anna@example.com borys@example.com', 'anna@example.com,borys', 'anna@example.com,borys@\u{FF45}xample.com', `anna@example.com,${tooLong}`].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, APP_ADMIN_EMAILS: value });

      assert.ok(lines.includes('  - APP_ADMIN_EMAILS must match format "email-list"'), value);
      assert.equal(lines.join('\n').includes('example.com'), false, value);
    });
  });

  test('takes the deep links of a native app separated by commas, with blanks around them and a trailing comma: an https URL or one of a reverse-domain scheme, each as URL writes it', () => {
    [
      'com.example.app:/oauth',
      ' com.example.app:/oauth , https://link.example.org/native ',
      'https://link.example.org/native,',
      ' , ',
    ].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, [NATIVE_KEY]: value })[NATIVE_KEY], value, value);
    });
  });

  test('refuses a list of deep links with an item of another scheme, another spelling, credentials, a query or a fragment, and does not print it', () => {
    [
      'http://link.example.org/native',
      'org.example.app',
      'myapp:/oauth',
      'Org.Example.App:/oauth',
      'https://link.example.org',
      'https://user@link.example.org/native',
      'https://link.example.org/native?app=1',
      'org.example.app:/oauth#top',
      'org.example.app:/oauth https://link.example.org/native',
    ].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, [NATIVE_KEY]: value });

      assert.ok(lines.includes(NATIVE_FORMAT_PROBLEM), value);
      assert.equal(lines.join('\n').includes('example.org'), false, value);
    });
  });

  test('splits a list of env alike for its format and for the config that reads it', () => {
    assert.deepEqual(readEnvList(' anna@example.com ,, borys@example.com, '), ['anna@example.com', 'borys@example.com']);
    assert.deepEqual(readEnvList(' , '), []);
    assert.deepEqual(readEnvList(), []);
  });

  test('keeps a variable the schema does not describe, such as the credentials of an OAuth provider', () => {
    const env = parseEnv({
      ...TEST_ENV,
      APP_OAUTH_GITHUB_CLIENT_ID: 'id',
      APP_OAUTH_GITHUB_CLIENT_SECRET: 'secret',
    });

    assert.equal(env.APP_OAUTH_GITHUB_CLIENT_ID, 'id');
    assert.equal(env.APP_OAUTH_GITHUB_CLIENT_SECRET, 'secret');
  });

  test('takes a Redis of its own for the cache only with its host and its port: a setting without the host would leave the cache in the main one', () => {
    const cache = { APP_CACHE_REDIS_HOST: 'cache.internal', APP_CACHE_REDIS_PORT: '6390' };

    assert.equal(parseEnv({ ...TEST_ENV, ...cache }).APP_CACHE_REDIS_PORT, 6390);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_CACHE_REDIS_HOST: 'cache.internal' })[1], '  - APP_CACHE_REDIS_PORT is required when APP_CACHE_REDIS_HOST is set');
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_CACHE_REDIS_PORT: '6390' })[1], '  - APP_CACHE_REDIS_HOST is required when APP_CACHE_REDIS_PORT is set');
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_CACHE_REDIS_USER: 'cache', APP_CACHE_REDIS_PASSWORD: 'secret' }).slice(1, 3), [
      '  - APP_CACHE_REDIS_HOST is required when APP_CACHE_REDIS_USER is set',
      '  - APP_CACHE_REDIS_HOST is required when APP_CACHE_REDIS_PASSWORD is set',
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_CACHE_REDIS_HOST: ' ', APP_CACHE_REDIS_PORT: '' }), []);
  });

  test('takes the five settings of S3 as they are written, for AWS, Cloudflare R2 and MinIO alike', () => {
    [S3_ENV, S3_R2_ENV, S3_MINIO_ENV].forEach((values) => {
      const env = parseEnv({ ...TEST_ENV, ...values });

      Object.entries(values).forEach(([key, value]) => assert.equal(env[key], value, key));
    });
  });

  test('takes the address of S3 only as an http or https URL without credentials, whitespace, a control character, a query, a fragment, a backslash or a closing slash, with a path the signer takes: the bucket and the key are joined to it', () => {
    assertTaken(S3_ENDPOINT_KEY, [S3_ENV[S3_ENDPOINT_KEY], S3_MINIO_ENV[S3_ENDPOINT_KEY], 'https://storage.example.com/s3'], S3_ENV);
    assertRefused(S3_ENDPOINT_KEY, S3_ENDPOINT_PROBLEM, [
      'https://s3.eu-central-1.amazonaws.com/',
      'https://storage.example.com/s3/',
      's3.eu-central-1.amazonaws.com',
      'ftp://s3.eu-central-1.amazonaws.com',
      'https://key:secret@s3.eu-central-1.amazonaws.com',
      'https://s3.eu-central-1.amazonaws.com?x-id=PutObject',
      'https://s3.eu-central-1.amazonaws.com#bucket',
      'https://s3.test?',
      'https://s3.test#',
      'https://s3.test/?',
      'https://s3.test\\',
      'https://s3.test/ ',
      'https://s3.test ',
      `https://s3.test/${LINE_FEED}`,
      'https://s3.test/s3%2Fb',
      'https://s3.test/%E0',
      'not a url',
    ], S3_ENV);
  });

  test('takes the region of S3 only as lower-case letters, digits and inner hyphens, such as eu-central-1, us-east-1 or auto', () => {
    assertTaken(S3_REGION_KEY, ['eu-central-1', 'us-east-1', 'auto', 'us-gov-west-1', 'garage'], S3_ENV);
    assertRefused(S3_REGION_KEY, S3_REGION_PROBLEM, [
      'EU',
      'Eu-central-1',
      'EU-CENTRAL-1',
      '-x',
      'eu-central-1-',
      'eu_central_1',
      'eu central 1',
      'eu-central-1/s3',
      ' us-east-1',
      'us-east-1 ',
      'eu-центр-1',
    ], S3_ENV);
  });

  test('takes the bucket of S3 only as 3 to 63 lower-case letters, digits, dots and hyphens, a letter or a digit first and last, without ".." and not an IPv4 address', () => {
    assertTaken(S3_BUCKET_KEY, ['my-bucket', 'a.b-c', 'abc', '123', '1.2.3', 'logs.example.com', 'nfs-test-0194d6a4-7c3e-7d5f-8a9b-0c1d2e3f4a5b', 'a'.repeat(63)], S3_ENV);
    assertRefused(S3_BUCKET_KEY, S3_BUCKET_PROBLEM, [
      'ab',
      'a'.repeat(64),
      'My-Bucket',
      'MYBUCKET',
      'a..b',
      'logs..example.com',
      '192.168.1.1',
      '-bucket',
      'bucket-',
      '.bucket',
      'bucket.',
      'my_bucket',
      'my bucket',
      'bucket/uploads',
      'bücket',
    ], S3_ENV);
  });

  test('takes the access key id of S3 as printable ASCII without spaces and without "/", which divides the credential scope of a signature', () => {
    assertTaken(S3_ACCESS_KEY_ID_KEY, ['AKIAIOSFODNN7EXAMPLE', 'minioadmin', S3_R2_ENV[S3_ACCESS_KEY_ID_KEY], 'GK31c2f218a2e44f485b94239e', 'key+id=1~!'], S3_ENV);
    assertRefused(S3_ACCESS_KEY_ID_KEY, S3_ACCESS_KEY_ID_PROBLEM, [
      'AKIA/EXAMPLE',
      'AKIA EXAMPLE',
      ' AKIAIOSFODNN7EXAMPLE',
      'AKIAIOSFODNN7EXAMPLE ',
      `AKIA${String.fromCharCode(9)}EXAMPLE`,
      `AKIA${String.fromCharCode(0x7F)}EXAMPLE`,
      'ключ',
    ], S3_ENV);
  });

  test('takes S3 only with all five of its settings: any of them without the bucket would leave the files on the disk of the app without a word', () => {
    const { [S3_BUCKET_KEY]: bucket, ...withoutBucket } = S3_ENV;
    const others = Object.keys(withoutBucket);

    assert.deepEqual(getProblems({ [S3_BUCKET_KEY]: bucket }), others.map((key) => describeDependency(key, S3_BUCKET_KEY)));
    assert.deepEqual(getProblems(withoutBucket), others.map((key) => describeDependency(S3_BUCKET_KEY, key)));
    others.forEach((key) => {
      assert.deepEqual(getProblems({ [key]: S3_ENV[key] }), [describeDependency(S3_BUCKET_KEY, key)], key);
      assert.deepEqual(getProblems({ ...S3_ENV, [key]: '' }), [describeDependency(key, S3_BUCKET_KEY)], key);
    });
    assert.deepEqual(getProblems(S3_ENV), []);
    assert.deepEqual(getProblems(Object.fromEntries(Object.keys(S3_ENV).map((key) => [key, ' ']))), []);
  });

  test('never prints the value of a setting of S3 in the error', () => {
    const values = {
      [S3_ENDPOINT_KEY]: 'https://secret-host.example.com/',
      [S3_REGION_KEY]: 'Secret-Region',
      [S3_BUCKET_KEY]: 'Secret_Bucket',
      [S3_ACCESS_KEY_ID_KEY]: 'secret key id',
      [S3_SECRET_KEY]: 'secret-access-key-value',
    };
    const text = getErrorLines({ ...TEST_ENV, ...values }).join('\n');
    const secretAlone = getErrorLines({ ...TEST_ENV, [S3_SECRET_KEY]: values[S3_SECRET_KEY] }).join('\n');

    [S3_ENDPOINT_KEY, S3_REGION_KEY, S3_BUCKET_KEY, S3_ACCESS_KEY_ID_KEY].forEach((key) => assert.match(text, new RegExp(`${key} must be `)));
    Object.values(values).forEach((value) => assert.equal(text.includes(value), false, value));
    assert.ok(secretAlone.includes(describeDependency(S3_BUCKET_KEY, S3_SECRET_KEY)));
    assert.equal(secretAlone.includes(values[S3_SECRET_KEY]), false);
  });

  test('takes the settings of SMTP: a host, a port as a plain integer between 1 and 65535, a user, a password and the From address', () => {
    const env = parseEnv({ ...TEST_ENV, ...SMTP_ENV, ...SMTP_CREDENTIALS_ENV });

    assert.deepEqual(
      [env.APP_SMTP_HOST, env.APP_SMTP_PORT, env.APP_SMTP_USER, env.APP_SMTP_PASSWORD, env.APP_SMTP_FROM],
      ['smtp.example.com', 587, 'mailer', 'mailer-password', 'info@example.com'],
    );
    assert.equal(parseEnv({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_PORT: '465' }).APP_SMTP_PORT, 465);
    ['abc', '0x1d1', '587.0', ' 587'].forEach((value) => {
      assert.ok(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_PORT: value }).includes('  - APP_SMTP_PORT must be integer'), value);
    });
    assert.ok(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_PORT: '0' }).includes('  - APP_SMTP_PORT must be >= 1'));
    assert.ok(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_PORT: '65536' }).includes('  - APP_SMTP_PORT must be <= 65535'));
  });

  test('takes the From address of SMTP only as one email, and does not print it', () => {
    const tooLong = `${'a'.repeat(EMAIL_MAX_LENGTH)}@example.com`;

    ['Info@Example.com', 'noreply@mail.example.com', 'noreply@mail_relay.example.com', 'info@приклад.укр', 'info@xn--80aikifvh.xn--j1amh'].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_FROM: value }).APP_SMTP_FROM, value);
    });

    ['info', 'info@', '@example.com', 'Example <info@example.com>', 'info@example.com,other@example.com', 'info@example.com other@example.com', 'info@\u{FF45}xample.com', tooLong].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_FROM: value });

      assert.ok(lines.includes('  - APP_SMTP_FROM must match format "email"'), value);
      assert.equal(lines.join('\n').includes('example.com'), false, value);
    });
  });

  test('takes SMTP only with its host, its port and its From address, and a user only with its password and the other way round: half of the settings would leave the channel off or sign in with half of a credential', () => {
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_SMTP_HOST: SMTP_ENV.APP_SMTP_HOST }).slice(1, -1), [
      '  - APP_SMTP_PORT is required when APP_SMTP_HOST is set',
      '  - APP_SMTP_FROM is required when APP_SMTP_HOST is set',
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, APP_SMTP_PORT: SMTP_ENV.APP_SMTP_PORT, APP_SMTP_FROM: SMTP_ENV.APP_SMTP_FROM }).slice(1, -1), [
      '  - APP_SMTP_HOST is required when APP_SMTP_PORT is set',
      '  - APP_SMTP_HOST is required when APP_SMTP_FROM is set',
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_USER: SMTP_CREDENTIALS_ENV.APP_SMTP_USER }).slice(1, -1), [
      '  - APP_SMTP_PASSWORD is required when APP_SMTP_USER is set',
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_PASSWORD: SMTP_CREDENTIALS_ENV.APP_SMTP_PASSWORD }).slice(1, -1), [
      '  - APP_SMTP_USER is required when APP_SMTP_PASSWORD is set',
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...SMTP_CREDENTIALS_ENV }).slice(1, -1), [
      '  - APP_SMTP_HOST is required when APP_SMTP_USER is set',
    ]);
  });

  test('takes SMTP without a user and a password, as a relay that lets the app in by its address takes it, and leaves a blank setting of SMTP unset', () => {
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...SMTP_ENV }), []);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...SMTP_ENV, ...SMTP_CREDENTIALS_ENV }), []);
    assert.deepEqual(getErrorLines({
      ...TEST_ENV, APP_SMTP_HOST: ' ', APP_SMTP_PORT: '', APP_SMTP_USER: '', APP_SMTP_PASSWORD: '', APP_SMTP_FROM: '',
    }), []);
    assert.equal(Object.hasOwn(parseEnv({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_USER: '' }), 'APP_SMTP_USER'), false);
  });

  test('takes the settings of Twilio and of Kyivstar, each value as it is written', () => {
    const values = { ...SMS_TEST_ENV, [KYIVSTAR_URL_KEY]: KYIVSTAR_SANDBOX_URL };
    const env = parseEnv({ ...TEST_ENV, ...values });

    Object.entries(values).forEach(([key, value]) => assert.equal(env[key], value, key));
  });

  test('takes the account SID of Twilio only as "AC" and 32 hexadecimal digits in lower case', () => {
    assertTaken(TWILIO_SID_KEY, [TWILIO_TEST_ENV[TWILIO_SID_KEY], `AC${'f'.repeat(32)}`], TWILIO_TEST_ENV);
    assertFormatRefused(TWILIO_SID_KEY, 'twilio-account-sid', [
      `AC${HEX_32.slice(1)}`,
      `AC${HEX_32}0`,
      `ac${HEX_32}`,
      `AC${HEX_32.toUpperCase()}`,
      `MG${HEX_32}`,
      `AC${'g'.repeat(32)}`,
      ` AC${HEX_32}`,
      `AC${HEX_32} `,
    ], TWILIO_TEST_ENV);
  });

  test('takes the auth token of Twilio only as 32 hexadecimal digits in lower case', () => {
    assertTaken(TWILIO_TOKEN_KEY, [HEX_32, 'f'.repeat(32)], TWILIO_TEST_ENV);
    assertFormatRefused(TWILIO_TOKEN_KEY, 'twilio-auth-token', [
      HEX_32.slice(1),
      `${HEX_32}0`,
      HEX_32.toUpperCase(),
      `${HEX_32.slice(1)}g`,
      `${HEX_32.slice(1)} `,
    ], TWILIO_TEST_ENV);
  });

  test('takes as the sender of Twilio a number in E.164 exactly, a name of 1 to 11 Latin letters, digits and inner spaces with a letter among them, or the SID of a Messaging Service', () => {
    assertTaken(TWILIO_FROM_KEY, ['+15005550006', '+380671234567', 'A', 'MyApp', 'My App 2026', 'ABCDEFGHIJK', '2FA', `MG${HEX_32}`], TWILIO_TEST_ENV);
    assertFormatRefused(TWILIO_FROM_KEY, 'twilio-sender', [
      '15005550006',
      '+1 500 555 0006',
      '+1-500-555-0006',
      '+15005550006 ',
      '+0671234567',
      '00380671234567',
      '+1500555000600000',
      'ABCDEFGHIJKL',
      '12345678',
      ' MyApp',
      'MyApp ',
      'My-App',
      'My_App',
      'Магазин',
      `MG${HEX_32.slice(1)}`,
      `MG${HEX_32.toUpperCase()}`,
    ], TWILIO_TEST_ENV);
  });

  test('takes the sender name of Kyivstar only as 1 to 11 Latin letters, digits and inner spaces with a letter among them, as written', () => {
    assertTaken(KYIVSTAR_FROM_KEY, ['TestSender', 'A', 'Shop 24', 'ABCDEFGHIJK', 'myshop', 'MyShop'], KYIVSTAR_TEST_ENV);
    assertFormatRefused(KYIVSTAR_FROM_KEY, 'sms-alpha-sender', [
      'ABCDEFGHIJKL',
      '+380671234567',
      '12345',
      ' Shop',
      'Shop ',
      'Shop-24',
      'Магазин',
      `MG${HEX_32}`,
    ], KYIVSTAR_TEST_ENV);
  });

  test('takes the API address of Kyivstar only as an http or https URL without credentials, whitespace, a control character, a query, a fragment, a backslash or a closing slash, the paths of a send are joined to it, its sandbox and mock servers among them', () => {
    assertTaken(KYIVSTAR_URL_KEY, [KYIVSTAR_SANDBOX_URL, 'https://api-gateway.kyivstar.ua/mock/rest/v1', 'http://127.0.0.1:9000/kyivstar/rest/v1'], KYIVSTAR_TEST_ENV);
    assertRefused(KYIVSTAR_URL_KEY, BASE_URL_PROBLEM, [
      'ftp://api-gateway.kyivstar.ua/rest/v1',
      'api-gateway.kyivstar.ua/rest/v1',
      'not a url',
      'https://user:pass@api-gateway.kyivstar.ua/rest/v1',
      'https://api-gateway.kyivstar.ua/sandbox/rest/v1/',
      'https://api-gateway.kyivstar.ua/',
      'https://api-gateway.kyivstar.ua/rest/v1?x=1',
      'https://api-gateway.kyivstar.ua/rest/v1#v1',
      'https://s3.test?',
      'https://s3.test#',
      'https://s3.test/?',
      'https://api-gateway.kyivstar.ua/rest/v1\\',
      'https://api-gateway.kyivstar.ua/rest/v1/ ',
      `https://api-gateway.kyivstar.ua/rest/v1/${LINE_FEED}`,
    ], KYIVSTAR_TEST_ENV);
  });

  test('takes Twilio only with its account SID, its auth token and its sender, and the token or the sender only with the SID: half of the settings would leave the provider off without a word', () => {
    const { [TWILIO_SID_KEY]: sid, [TWILIO_TOKEN_KEY]: token, [TWILIO_FROM_KEY]: from } = TWILIO_TEST_ENV;

    assert.deepEqual(getProblems({ [TWILIO_SID_KEY]: sid }), [
      describeDependency(TWILIO_TOKEN_KEY, TWILIO_SID_KEY),
      describeDependency(TWILIO_FROM_KEY, TWILIO_SID_KEY),
    ]);
    assert.deepEqual(getProblems({ [TWILIO_SID_KEY]: sid, [TWILIO_TOKEN_KEY]: token }), [describeDependency(TWILIO_FROM_KEY, TWILIO_SID_KEY)]);
    assert.deepEqual(getProblems({ [TWILIO_SID_KEY]: sid, [TWILIO_FROM_KEY]: from }), [describeDependency(TWILIO_TOKEN_KEY, TWILIO_SID_KEY)]);
    assert.deepEqual(getProblems({ [TWILIO_TOKEN_KEY]: token }), [describeDependency(TWILIO_SID_KEY, TWILIO_TOKEN_KEY)]);
    assert.deepEqual(getProblems({ [TWILIO_FROM_KEY]: from }), [describeDependency(TWILIO_SID_KEY, TWILIO_FROM_KEY)]);
    assert.deepEqual(getProblems({ [TWILIO_TOKEN_KEY]: token, [TWILIO_FROM_KEY]: from }), [
      describeDependency(TWILIO_SID_KEY, TWILIO_TOKEN_KEY),
      describeDependency(TWILIO_SID_KEY, TWILIO_FROM_KEY),
    ]);
    assert.deepEqual(getProblems(TWILIO_TEST_ENV), []);
    assert.deepEqual(getProblems({ [TWILIO_SID_KEY]: ' ', [TWILIO_TOKEN_KEY]: '', [TWILIO_FROM_KEY]: '' }), []);
  });

  test('takes Kyivstar only with its client id, its client secret and its sender, and each of the others, the API address among them, only with the client id', () => {
    const { [KYIVSTAR_ID_KEY]: id, [KYIVSTAR_SECRET_KEY]: secret, [KYIVSTAR_FROM_KEY]: from } = KYIVSTAR_TEST_ENV;

    assert.deepEqual(getProblems({ [KYIVSTAR_ID_KEY]: id }), [
      describeDependency(KYIVSTAR_SECRET_KEY, KYIVSTAR_ID_KEY),
      describeDependency(KYIVSTAR_FROM_KEY, KYIVSTAR_ID_KEY),
    ]);
    assert.deepEqual(getProblems({ [KYIVSTAR_ID_KEY]: id, [KYIVSTAR_SECRET_KEY]: secret }), [describeDependency(KYIVSTAR_FROM_KEY, KYIVSTAR_ID_KEY)]);
    assert.deepEqual(getProblems({ [KYIVSTAR_ID_KEY]: id, [KYIVSTAR_FROM_KEY]: from }), [describeDependency(KYIVSTAR_SECRET_KEY, KYIVSTAR_ID_KEY)]);
    assert.deepEqual(getProblems({ [KYIVSTAR_SECRET_KEY]: secret, [KYIVSTAR_FROM_KEY]: from, [KYIVSTAR_URL_KEY]: KYIVSTAR_SANDBOX_URL }), [
      describeDependency(KYIVSTAR_ID_KEY, KYIVSTAR_SECRET_KEY),
      describeDependency(KYIVSTAR_ID_KEY, KYIVSTAR_FROM_KEY),
      describeDependency(KYIVSTAR_ID_KEY, KYIVSTAR_URL_KEY),
    ]);
    assert.deepEqual(getProblems({ [KYIVSTAR_URL_KEY]: KYIVSTAR_SANDBOX_URL }), [describeDependency(KYIVSTAR_ID_KEY, KYIVSTAR_URL_KEY)]);
    assert.deepEqual(getProblems(KYIVSTAR_TEST_ENV), []);
    assert.deepEqual(getProblems({ ...KYIVSTAR_TEST_ENV, [KYIVSTAR_URL_KEY]: KYIVSTAR_SANDBOX_URL }), []);
    assert.deepEqual(getProblems({
      [KYIVSTAR_ID_KEY]: ' ', [KYIVSTAR_SECRET_KEY]: '', [KYIVSTAR_FROM_KEY]: '', [KYIVSTAR_URL_KEY]: '',
    }), []);
  });

  test('takes either SMS provider without the other, and both', () => {
    [TWILIO_TEST_ENV, KYIVSTAR_TEST_ENV, SMS_TEST_ENV].forEach((values) => assert.deepEqual(getErrorLines({ ...TEST_ENV, ...values }), []));
  });

  test('never prints the value of an SMS setting in the error', () => {
    const values = {
      [TWILIO_SID_KEY]: 'AC-secret-account-sid',
      [TWILIO_TOKEN_KEY]: 'secret-auth-token',
      [TWILIO_FROM_KEY]: '+secret-sender',
      [KYIVSTAR_ID_KEY]: 'secret-client-id',
      [KYIVSTAR_SECRET_KEY]: 'secret-client-secret',
      [KYIVSTAR_FROM_KEY]: 'secret-sender-name',
      [KYIVSTAR_URL_KEY]: 'ftp://secret-host.example.com/rest/v1',
    };
    const text = getErrorLines({ ...TEST_ENV, ...values }).join('\n');
    const secretAlone = getErrorLines({ ...TEST_ENV, [KYIVSTAR_SECRET_KEY]: values[KYIVSTAR_SECRET_KEY], [TWILIO_TOKEN_KEY]: HEX_32 }).join('\n');

    [TWILIO_SID_KEY, TWILIO_TOKEN_KEY, TWILIO_FROM_KEY, KYIVSTAR_FROM_KEY].forEach((key) => assert.match(text, new RegExp(`${key} must match format`)));
    assert.match(text, new RegExp(`${KYIVSTAR_URL_KEY} must be an http or https URL`));
    Object.values(values).forEach((value) => assert.equal(text.includes(value), false, value));
    assert.match(secretAlone, new RegExp(`${KYIVSTAR_ID_KEY} is required`));
    assert.match(secretAlone, new RegExp(`${TWILIO_SID_KEY} is required`));
    [values[KYIVSTAR_SECRET_KEY], HEX_32].forEach((value) => assert.equal(secretAlone.includes(value), false, value));
  });

  test('takes the token and the username of the bot of the notifications as they are written, beside the bot of the alerts or as that same bot', () => {
    const sameBot = { ...TELEGRAM_TEST_ENV, [TELEGRAM_TOKEN_KEY]: TELEGRAM_TEST_ENV[BOT_TOKEN_KEY], [TELEGRAM_USERNAME_KEY]: 'AcmeAlertsBot' };

    [TELEGRAM_BOT_ENV, { ...TELEGRAM_TEST_ENV, ...TELEGRAM_BOT_ENV }, sameBot].forEach((values) => {
      const env = parseEnv({ ...TEST_ENV, ...values });

      Object.entries(values).forEach(([key, value]) => assert.equal(env[key], value, key));
    });
  });

  test('takes the secret of a reCAPTCHA key as base64url of any length, leaves a blank one unset, and never prints it', () => {
    assertTaken(RECAPTCHA_SECRET_KEY, [CAPTCHA_TEST_ENV[RECAPTCHA_SECRET_KEY], '6LeIxAcTAAAAAGG-vFI1TnRWxMZNFuojJ4WifJWe', 'x']);
    assertFormatRefused(RECAPTCHA_SECRET_KEY, 'base64url', ['secret with spaces', 'secret$', 'se"cret', 'sec\\ret', 'secret=']);
    assert.equal(parseEnv({ ...TEST_ENV, [RECAPTCHA_SECRET_KEY]: ' ' })[RECAPTCHA_SECRET_KEY], undefined);
    assert.equal(getErrorLines({ ...TEST_ENV, [RECAPTCHA_SECRET_KEY]: 'leaked$secret' }).join('\n').includes('leaked$secret'), false);
  });

  test('takes the token of the bot of the notifications in the format of the token of a bot', () => {
    assertTaken(TELEGRAM_TOKEN_KEY, ['123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', TELEGRAM_BOT_ENV[TELEGRAM_TOKEN_KEY]], TELEGRAM_BOT_ENV);
    assertFormatRefused(TELEGRAM_TOKEN_KEY, 'telegram-bot-token', ['ABC-DEF1234ghIkl', '123456', '123456:', 'bot123456:ABC', '123456:ABC DEF'], TELEGRAM_BOT_ENV);
  });

  test('takes the username of a bot without its "@": 5 to 32 Latin letters, digits and underscores, a letter first and "bot" in any case last', () => {
    assertTaken(TELEGRAM_USERNAME_KEY, ['AcmeNoticesBot', 'acme_bot', 'abbot', 'A1_BOT', 'AcmeBoT', `a${'b'.repeat(28)}bot`], TELEGRAM_BOT_ENV);
    assertFormatRefused(TELEGRAM_USERNAME_KEY, 'telegram-bot-username', [
      '@AcmeNoticesBot',
      'AcmeNotices',
      'AcmeBots',
      'acme-bot',
      'acme bot',
      '1acmebot',
      '_acmebot',
      'abot',
      `a${'b'.repeat(29)}bot`,
      'АкмеBot',
      ' AcmeBot',
      'AcmeBot ',
      'https://t.me/AcmeBot',
    ], TELEGRAM_BOT_ENV);
  });

  test('takes the token and the username of the bot of the notifications only together: one without the other would leave the channel off without a word', () => {
    assert.deepEqual(getProblems({ [TELEGRAM_TOKEN_KEY]: TELEGRAM_BOT_ENV[TELEGRAM_TOKEN_KEY] }), [describeDependency(TELEGRAM_USERNAME_KEY, TELEGRAM_TOKEN_KEY)]);
    assert.deepEqual(getProblems({ [TELEGRAM_USERNAME_KEY]: TELEGRAM_BOT_ENV[TELEGRAM_USERNAME_KEY] }), [describeDependency(TELEGRAM_TOKEN_KEY, TELEGRAM_USERNAME_KEY)]);
    assert.deepEqual(getProblems(TELEGRAM_BOT_ENV), []);
    assert.deepEqual(getProblems({ [TELEGRAM_TOKEN_KEY]: ' ', [TELEGRAM_USERNAME_KEY]: '' }), []);
  });

  test('never prints the value of a setting of the bot of the notifications in the error', () => {
    const values = { [TELEGRAM_TOKEN_KEY]: 'secret-notices-token', [TELEGRAM_USERNAME_KEY]: '@secret_name_bot' };
    const text = getErrorLines({ ...TEST_ENV, ...values }).join('\n');
    const tokenAlone = getErrorLines({ ...TEST_ENV, [TELEGRAM_TOKEN_KEY]: TELEGRAM_BOT_ENV[TELEGRAM_TOKEN_KEY] }).join('\n');

    [TELEGRAM_TOKEN_KEY, TELEGRAM_USERNAME_KEY].forEach((key) => assert.match(text, new RegExp(`${key} must match format`)));
    Object.values(values).forEach((value) => assert.equal(text.includes(value), false, value));
    assert.match(tokenAlone, new RegExp(`${TELEGRAM_USERNAME_KEY} is required`));
    assert.equal(tokenAlone.includes(TELEGRAM_BOT_ENV[TELEGRAM_TOKEN_KEY]), false);
  });

  test('takes the key of a service account of FCM as base64url of its JSON key file, as keygen writes it, with or without private_key_id, and leaves a blank one unset', () => {
    assertTaken(FCM_KEY, [FCM_TEST_ENV[FCM_KEY], toServiceAccountEnvValue({ ...FCM_FIELDS, private_key_id: null })]);
    assert.equal(parseEnv({ ...TEST_ENV, [FCM_KEY]: ' ' })[FCM_KEY], undefined);
  });

  test('refuses a key of a service account that is no base64url of a JSON key file of type "service_account" with project_id, client_email and a private RSA key, and never prints it', () => {
    const refused = listRefusedServiceAccounts();

    assertRefused(FCM_KEY, FCM_PROBLEM, refused);
    refused.forEach((value, index) => {
      const text = getErrorLines({ ...TEST_ENV, [FCM_KEY]: value }).join('\n');

      assert.equal(text.includes(value) || text.includes(FCM_KEY_LINE), false, String(index));
    });
  });

  test('takes the private key of Web Push as keygen writes it, 32 bytes of a P-256 scalar in base64url, and leaves a blank one unset', () => {
    assertTaken(WEB_PUSH_KEY, [WEB_PUSH_TEST_ENV[WEB_PUSH_KEY], RFC_8291_PRIVATE_KEY]);
    assert.equal(parseEnv({ ...TEST_ENV, [WEB_PUSH_KEY]: ' ' })[WEB_PUSH_KEY], undefined);
  });

  test('refuses a private key of Web Push that is no P-256 scalar of 32 bytes in strict base64url, and never prints it', () => {
    const refused = listRefusedWebPushKeys();

    assertRefused(WEB_PUSH_KEY, WEB_PUSH_PROBLEM, refused);
    refused.forEach((value, index) => {
      assert.equal(getErrorLines({ ...TEST_ENV, [WEB_PUSH_KEY]: value }).join('\n').includes(value), false, String(index));
    });
  });

  test('takes the token of a Telegram bot only as digits, a colon and letters', () => {
    ['123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', TELEGRAM_TEST_ENV[BOT_TOKEN_KEY]].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, ...TELEGRAM_TEST_ENV, [BOT_TOKEN_KEY]: value })[BOT_TOKEN_KEY], value);
    });

    ['ABC-DEF1234ghIkl', '123456', '123456:', ':ABC-DEF', 'bot123456:ABC', '12a456:ABC', '123456:ABC DEF', '123456:ABC/DEF'].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, ...TELEGRAM_TEST_ENV, [BOT_TOKEN_KEY]: value });

      assert.ok(lines.includes(`  - ${BOT_TOKEN_KEY} must match format "telegram-bot-token"`), value);
    });
  });

  test('takes the id of a Telegram chat as digits, negative for a group, or as the @name of a public channel', () => {
    ['-1001234567890', '123456789', '@public_channel', '@abcde', `@a${'b'.repeat(31)}`].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, ...TELEGRAM_TEST_ENV, [CHAT_ID_KEY]: value })[CHAT_ID_KEY], value);
    });

    ['channel', '@abcd', `@a${'b'.repeat(32)}`, '@1channel', '@public-channel', '--100', '-', '+100', '100.5', '@'].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, ...TELEGRAM_TEST_ENV, [CHAT_ID_KEY]: value });

      assert.ok(lines.includes(`  - ${CHAT_ID_KEY} must match format "telegram-chat-id"`), value);
    });
  });

  test('takes the token and the chat id of Telegram only together: one without the other would leave the channel off', () => {
    assert.deepEqual(getErrorLines({ ...TEST_ENV, [BOT_TOKEN_KEY]: TELEGRAM_TEST_ENV[BOT_TOKEN_KEY] }).slice(1, -1), [
      `  - ${CHAT_ID_KEY} is required when ${BOT_TOKEN_KEY} is set`,
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, [CHAT_ID_KEY]: TELEGRAM_TEST_ENV[CHAT_ID_KEY] }).slice(1, -1), [
      `  - ${BOT_TOKEN_KEY} is required when ${CHAT_ID_KEY} is set`,
    ]);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, ...TELEGRAM_TEST_ENV }), []);
    assert.deepEqual(getErrorLines({ ...TEST_ENV, [BOT_TOKEN_KEY]: ' ', [CHAT_ID_KEY]: '' }), []);
  });

  test('takes the address of a webhook, of Slack and of Discord only as an http or https URL without credentials, which fetch() refuses', () => {
    ALERT_URL_KEYS.forEach((key) => {
      ['http://127.0.0.1:9000/hook', 'https://alerts.example.com/hook?channel=ops'].forEach((value) => {
        assert.equal(parseEnv({ ...TEST_ENV, [key]: value })[key], value, `${key}=${value}`);
      });

      ['ftp://alerts.example.com/hook', 'not a url', 'mailto:ops@example.com', 'file:///etc/hook', '//alerts.example.com/hook', 'https://user:pass@alerts.example.com/hook', 'https://user@alerts.example.com/hook'].forEach((value) => {
        assert.ok(getErrorLines({ ...TEST_ENV, [key]: value }).includes(`  - ${key} must match format "url"`), `${key}=${value}`);
      });
    });
  });

  test('never prints the value of an alert setting in the error', () => {
    const values = {
      [BOT_TOKEN_KEY]: 'secret-bot-token',
      [CHAT_ID_KEY]: '@x-secret-chat',
      APP_ALERT_WEBHOOK_URL: 'ftp://secret-host.example.com/secret-path',
      APP_ALERT_SLACK_URL: 'not a secret url',
      APP_ALERT_DISCORD_URL: 'mailto:secret@example.com',
    };
    const text = getErrorLines({ ...TEST_ENV, ...values }).join('\n');
    const tokenAlone = getErrorLines({ ...TEST_ENV, [BOT_TOKEN_KEY]: '987654:secret-token_value' }).join('\n');

    [BOT_TOKEN_KEY, CHAT_ID_KEY, ...ALERT_URL_KEYS].forEach((key) => assert.match(text, new RegExp(`${key} must match format`)));
    Object.values(values).forEach((value) => assert.equal(text.includes(value), false, value));
    assert.match(tokenAlone, new RegExp(`${CHAT_ID_KEY} is required`));
    assert.equal(tokenAlone.includes('987654:secret-token_value'), false);
  });

  test('takes the CA of the database as the path of a file, and leaves a blank one unset', async (t) => {
    const path = await writeCaFile(await createWorkDir(t));

    assert.equal(parseEnv({ ...TEST_ENV, [CA_KEY]: path })[CA_KEY], path);
    assert.equal(Object.hasOwn(parseEnv({ ...TEST_ENV, [CA_KEY]: ' ' }), CA_KEY), false);
  });

  test('refuses a CA of the database that is missing or a directory, and does not print the path', async (t) => {
    const directory = await createWorkDir(t);

    [nodePath.join(directory, CA_FILE_NAME), directory].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, [CA_KEY]: value });

      assert.ok(lines.includes(`  - ${NO_CA_FILE}`), value);
      assert.equal(lines.join('\n').includes(directory), false, value);
    });
  });
});

describe('initEnv in a process of its own', () => {
  test('fails with the list of variables when there is no .env', async (t) => {
    const cwd = await createWorkDir(t);
    const { code, stdout, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /Invalid environment variables:/);
    ENV_SCHEMA.required.forEach((name) => assert.ok(stderr.includes(`  - ${name} is required`)));
  });

  test('reads .env from the working directory and forces UTC', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_MODE: 'dev' });
    const { code, stdout } = await runNode(PRINT_ENV, { cwd, env: { TZ: 'America/New_York' } });
    const { env, timeZone } = JSON.parse(stdout);

    assert.equal(code, 0);
    assert.equal(env.APP_MODE, 'dev');
    assert.equal(env.APP_HOST, TEST_ENV.APP_HOST);
    assert.equal(env.APP_VERSION, packageData.version);
    assert.equal(timeZone, 'UTC');
  });

  test('fails on an invalid .env and names the variables', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_JWT_ACCESS_SECRET: 'short', APP_DATABASE_PORT: 'abc' });
    const { code, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.match(stderr, /APP_JWT_ACCESS_SECRET must be at least 32 characters long/);
    assert.match(stderr, /APP_DATABASE_PORT must be integer/);
  });

  test('treats an empty value in .env as not set', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_HOST: '', APP_MODE: '' });
    const { code, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.match(stderr, /APP_HOST is required/);
    assert.doesNotMatch(stderr, /APP_MODE/);
  });

  test('lets a variable of the environment win over .env and keeps APP_* apart from system variables', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_HOST: 'from-file.test' });
    const { stdout } = await runNode(PRINT_ENV, { cwd, env: { APP_HOST: 'from-env.test' } });
    const { env, systemKeys } = JSON.parse(stdout);

    assert.equal(env.APP_HOST, 'from-env.test');
    assert.equal(env.APP_DATABASE_NAME, TEST_ENV.APP_DATABASE_NAME);
    assert.ok(systemKeys.length > 0);
    assert.deepEqual(systemKeys.filter((key) => key.startsWith('APP_')), []);
  });

  test('names the .env it looked for', async (t) => {
    const cwd = await createWorkDir(t);
    const { stderr } = await runNode(PRINT_ENV, { cwd });

    assert.ok(stderr.includes(nodePath.join(cwd, '.env')));
  });

  test('fails on whitespace after an empty value instead of losing the next variable', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_REDIS_USER: '   ' });
    const { code, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.match(stderr, /APP_REDIS_USER swallowed the next line of \.env/);
  });

  test('fails on an alert address that is not an http or https URL, and does not print it', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, APP_ALERT_SLACK_URL: 'ftp://secret-host.example.com/hook', APP_ALERT_DISCORD_URL: 'not a url' });
    const { code, stdout, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /APP_ALERT_SLACK_URL must match format "url"/);
    assert.match(stderr, /APP_ALERT_DISCORD_URL must match format "url"/);
    assert.equal(stderr.includes('secret-host'), false);
  });

  test('reads a relative path of the CA of the database from the working directory', async (t) => {
    const cwd = await createWorkDir(t, { ...TEST_ENV, [CA_KEY]: CA_FILE_NAME });
    const missing = await runNode(PRINT_ENV, { cwd });

    await writeCaFile(cwd);

    const found = await runNode(PRINT_ENV, { cwd });

    assert.equal(missing.code, 1);
    assert.ok(missing.stderr.includes(NO_CA_FILE));
    assert.equal(found.code, 0);
    assert.equal(JSON.parse(found.stdout).env[CA_KEY], CA_FILE_NAME);
  });

  test('fails on a .env saved with a byte order mark', async (t) => {
    const cwd = await createWorkDir(t, `${String.fromCharCode(0xFEFF)}APP_MODE=dev\n`);
    const { code, stderr } = await runNode(PRINT_ENV, { cwd });

    assert.equal(code, 1);
    assert.match(stderr, /starts with a UTF-8 byte order mark/);
  });
});

describe('isCi', () => {
  test('follows the CI variable', async (t) => {
    const cwd = await createWorkDir(t, TEST_ENV);
    const results = await Promise.all(
      ['true', '1', 'false', '0', ''].map((CI) => runNode(PRINT_ENV, { cwd, env: { CI } })),
    );

    assert.deepEqual(
      results.map(({ stdout }) => JSON.parse(stdout).isCi),
      [true, true, false, false, false],
    );
    assert.equal(typeof isCi(), 'boolean');
  });
});

describe('isTwilioServiceSid', () => {
  test('takes "MG" and 32 hexadecimal digits in lower case, the SID of a Messaging Service, and nothing else', () => {
    [`MG${HEX_32}`, `MG${'f'.repeat(32)}`].forEach((value) => assert.equal(isTwilioServiceSid(value), true, value));
    [
      `MG${HEX_32.slice(1)}`,
      `MG${HEX_32}0`,
      `mg${HEX_32}`,
      `MG${HEX_32.toUpperCase()}`,
      `AC${HEX_32}`,
      ` MG${HEX_32}`,
      `MG${HEX_32} `,
      `MG${HEX_32}\n`,
      '+15005550006',
      'MyApp',
      'MG',
      '',
      null,
      undefined,
      42,
      [`MG${HEX_32}`],
    ].forEach((value) => assert.equal(isTwilioServiceSid(value), false, JSON.stringify(value)));
  });
});

describe('parseFcmServiceAccount', () => {
  test('gives the project, the email of the account, the id of its key and the PEM of the key, as the key file writes them', () => {
    assert.deepEqual(parseFcmServiceAccount(FCM_TEST_ENV[FCM_KEY]), {
      projectId: FCM_FIELDS.project_id,
      clientEmail: FCM_FIELDS.client_email,
      privateKeyId: FCM_FIELDS.private_key_id,
      privateKey: FCM_FIELDS.private_key,
    });
  });

  test('gives null for the id of a key the file does not name, which the assertions then go without', () => {
    assert.equal(parseFcmServiceAccount(toServiceAccountEnvValue({ ...FCM_FIELDS, private_key_id: null })).privateKeyId, null);
  });

  test('gives null for anything else: a value that is no strict base64url, no JSON object, or a key file with a field missing or wrong', () => {
    [...listRefusedServiceAccounts(), undefined, null, '', 42, {}].forEach((value, index) => {
      assert.equal(parseFcmServiceAccount(value), null, String(index));
    });
  });
});

describe('parseWebPushPrivateKey', () => {
  test('gives the key as it is set and the public point it makes, as RFC 8291 pairs its keys', () => {
    assert.deepEqual(parseWebPushPrivateKey(RFC_8291_PRIVATE_KEY), { privateKey: RFC_8291_PRIVATE_KEY, publicKey: RFC_8291_PUBLIC_KEY });
    assert.deepEqual(parseWebPushPrivateKey(WEB_PUSH_TEST_ENV[WEB_PUSH_KEY]), WEB_PUSH_KEYS);
  });

  test('gives null for anything else: no P-256 scalar of 32 bytes in strict base64url, or no text', () => {
    [...listRefusedWebPushKeys(), '', ' ', undefined, null, 42, Buffer.from(RFC_8291_PRIVATE_KEY, 'base64url')].forEach((value, index) => {
      assert.equal(parseWebPushPrivateKey(value), null, String(index));
    });
  });
});

describe('.env.example', () => {
  test('lists exactly the variables of the manifest', async () => {
    const content = await readFile(resolvePath('.env.example'), 'utf8');
    const listed = content.match(/^APP_[A-Z0-9_]+(?==)/gm);
    const packageKeys = ['APP_NAME', 'APP_NAME_FORMATTED', 'APP_VERSION', 'APP_AUTHOR', 'APP_REPOSITORY', 'APP_DESCRIPTION'];
    const oauthKeys = listed.filter((key) => key.startsWith('APP_OAUTH_'));
    const expected = Object.keys(ENV_SCHEMA.properties).filter((key) => !packageKeys.includes(key));

    assert.deepEqual(listed.filter((key) => !oauthKeys.includes(key)).sort(), expected.sort());
    assert.ok(oauthKeys.length > 0);
    assert.equal(new Set(listed).size, listed.length);
  });

  test('holds only values the manifest accepts', async () => {
    const content = await readFile(resolvePath('.env.example'), 'utf8');
    const values = Object.fromEntries(
      content
        .match(/^APP_[A-Z0-9_]+=.+$/gm)
        .map((line) => line.split(/=(.*)/).slice(0, 2)),
    );

    assert.equal(values.APP_MODE, 'prod');
    assert.equal(values.APP_PROTOCOL, 'https');
    assert.doesNotThrow(() => createTestEnv(values));
  });
});
