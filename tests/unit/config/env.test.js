import {
  ENV_SCHEMA,
  isCi,
  parseEnv,
  readEnvList,
} from '#config/env.js';
import { resolvePath } from '#config/path.js';
import packageData from '#root/package.json' with { type: 'json' };
import { TELEGRAM_TEST_ENV } from '#root/tests/helper/alert.js';
import { TEST_ENV, createTestEnv } from '#root/tests/helper/config.js';
import { createWorkDir, runNode } from '#root/tests/helper/process.js';
import { createCertificate } from '#root/tests/helper/tls.js';
import { EMAIL_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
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

// Never sent anywhere: an env test only reads them.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: 'smtp.example.com',
  APP_SMTP_PORT: '587',
  APP_SMTP_FROM: 'info@example.com',
});
const SMTP_CREDENTIALS_ENV = Object.freeze({ APP_SMTP_USER: 'mailer', APP_SMTP_PASSWORD: 'mailer-password' });

function getErrorLines(values) {
  try {
    parseEnv(values);
  } catch (error) {
    return error.message.split('\n');
  }

  return [];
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

  test('takes the admin emails as addresses separated by commas, with blanks around them and a trailing comma', () => {
    ['anna@example.com', ' Anna@Example.com , borys@example.com ', 'anna@example.com,', 'anna@example.com,,borys@example.com', ' , '].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, APP_ADMIN_EMAILS: value }).APP_ADMIN_EMAILS, value, value);
    });
  });

  test('refuses an admin email list with an item that is no address, and does not print it', () => {
    const tooLong = `${'a'.repeat(EMAIL_MAX_LENGTH)}@example.com`;

    ['anna', 'anna@example.com;borys@example.com', 'anna@example.com borys@example.com', 'anna@example.com,borys', `anna@example.com,${tooLong}`].forEach((value) => {
      const lines = getErrorLines({ ...TEST_ENV, APP_ADMIN_EMAILS: value });

      assert.ok(lines.includes('  - APP_ADMIN_EMAILS must match format "email-list"'), value);
      assert.equal(lines.join('\n').includes('example.com'), false, value);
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

    ['Info@Example.com', 'noreply@mail.example.com'].forEach((value) => {
      assert.equal(parseEnv({ ...TEST_ENV, ...SMTP_ENV, APP_SMTP_FROM: value }).APP_SMTP_FROM, value);
    });

    ['info', 'info@', '@example.com', 'Example <info@example.com>', 'info@example.com,other@example.com', 'info@example.com other@example.com', tooLong].forEach((value) => {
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
