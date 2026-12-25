import { parseEnv, readEnv } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { createUploadConfig } from '#config/upload.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, pick } from '#utils/object.js';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { parseEnv as parseEnvText } from 'node:util';

const ENV_QUOTES = Object.freeze(['', '"', '\'']);

// Ports beside the usual 3306 and 6379 keep a run without these variables off a server of another project.
const SERVICE_ENV = Object.freeze({
  APP_DATABASE_HOST: '127.0.0.1',
  APP_DATABASE_PORT: '3307',
  APP_DATABASE_USER: 'root',
  APP_DATABASE_PASSWORD: 'root',
  APP_REDIS_HOST: '127.0.0.1',
  APP_REDIS_PORT: '6380',
  APP_REDIS_USER: 'admin',
  APP_REDIS_PASSWORD: 'admin',
});

export const TEST_ENV = Object.freeze({
  APP_HOST: 'app.test',
  APP_DATABASE_NAME: 'nfs_test',
  APP_JWT_ACCESS_SECRET: 'test-access-secret-0123456789-abcdef',
  APP_JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789-abcdef',
  ...SERVICE_ENV,
});

export const SITE_TEST_ENV = Object.freeze({ APP_SITE_HOST: 'www.app.test' });

// node:test runs every test file in a process of its own: the UUIDv7 tells its keys from those of the files beside it.
export const REDIS_TEST_PREFIX = 'nfs-test:';
export const PROCESS_KEY_PREFIX = `${REDIS_TEST_PREFIX}${uuidv7()}:`;

export const PROCESS_UPLOAD_ROOT = nodePath.join(tmpdir(), `nfs-test-upload-${uuidv7()}`);

const TEST_CONFIG = Object.freeze({
  logger: { level: 'silent', isPretty: false },
  db: {
    migrationLockTimeout: '5s',
    migrationTableLockTimeout: '2s',
    lockWaitTimeout: '3s',
    transactionTimeout: '10s',
    killInterval: '0.1s',
  },
  redis: { keyPrefix: PROCESS_KEY_PREFIX },
  upload: { storage: { ...createUploadConfig().storage, root: PROCESS_UPLOAD_ROOT } },
});

function readServiceEnv() {
  const env = readEnv();

  return Object.fromEntries(
    Object.keys(SERVICE_ENV)
      .filter((key) => env[key])
      .map((key) => [key, env[key]]),
  );
}

export function createTestEnv(overrides = {}) {
  return parseEnv({
    ...TEST_ENV,
    ...readServiceEnv(),
    ...overrides,
  });
}

function formatEnvLine(key, value) {
  const text = String(value);
  const line = ENV_QUOTES.map((quote) => `${key}=${quote}${text}${quote}`).find((spelling) => parseEnvText(spelling)[key] === text);

  if (line === undefined) {
    throw new Error(`formatServiceTestEnvFile() has no spelling of ${key} that a .env reads back as it is`);
  }

  return `${line}\n`;
}

// A bare value of .env ends at "#" and loses its blanks, so each goes in the first spelling that reads back as it is.
export function formatServiceTestEnvFile() {
  return Object.entries(pick(createTestEnv(), Object.keys(SERVICE_ENV)))
    .map(([key, value]) => formatEnvLine(key, value))
    .join('');
}

// A section is merged one level deep: a nested object of a section, such as app.validation, is replaced whole.
export function createTestConfig({ env = {}, ...sections } = {}) {
  const config = createConfig(createTestEnv(env));
  const names = [...new Set([...Object.keys(TEST_CONFIG), ...Object.keys(sections)])];
  const unknownName = names.find((name) => !Object.hasOwn(config, name));

  if (unknownName) {
    throw new Error(`createTestConfig(): config has no "${unknownName}" section`);
  }

  return freezeDeep({
    ...config,
    ...Object.fromEntries(
      names.map((name) => [name, { ...config[name], ...TEST_CONFIG[name], ...sections[name] }]),
    ),
  });
}
