import { createConfig } from '#config/index.js';
import { PAGINATION } from '#config/pagination.js';
import { absPath } from '#config/path.js';
import { SCHEMA_LIMITS } from '#config/schema.js';
import { STORAGE_DRIVER } from '#enums/storage-driver.js';
import packageData from '#root/package.json' with { type: 'json' };
import {
  createTestConfig,
  createTestEnv,
  PROCESS_UPLOAD_ROOT,
  SITE_TEST_ENV,
} from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { UUID_LENGTH, uuidVersion } from '#utils/id.js';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { describe, test } from 'node:test';

const UUID_V7 = 7;

function isInside(directory, path) {
  const relative = nodePath.relative(directory, path);

  return relative !== '' && !relative.startsWith('..') && !nodePath.isAbsolute(relative);
}

describe('createConfig', () => {
  test('requires the result of initEnv', () => {
    assert.throws(() => createConfig(), TypeError);
    assert.throws(() => createConfig({}), TypeError);
  });

  test('returns a frozen tree', () => {
    const config = createConfig(createTestEnv());

    assert.ok(isDeepFrozen(config));
    assert.throws(() => { config.app.mode = 'dev'; }, TypeError);
  });

  test('carries the app version and name from package.json', () => {
    const config = createConfig(createTestEnv());

    assert.equal(config.app.version, packageData.version);
    assert.equal(config.app.name, packageData.name);
  });

  test('derives the mode flags and the public url from env', () => {
    const prod = createConfig(createTestEnv({ APP_MODE: 'prod', APP_PROTOCOL: 'https', APP_HOST: 'example.com' }));
    const dev = createConfig(createTestEnv({ APP_MODE: 'dev', APP_PROTOCOL: 'http', APP_HOST: '127.0.0.1:4173' }));

    assert.equal(prod.app.isDev, false);
    assert.equal(prod.logger.isPretty, false);
    assert.equal(prod.app.url, 'https://example.com');

    assert.equal(dev.app.isDev, true);
    assert.equal(dev.logger.isPretty, true);
    assert.equal(dev.app.url, 'http://127.0.0.1:4173');
  });

  test('puts the site on the address of the app without APP_SITE_HOST, and the markers on no domain', () => {
    [
      createConfig(createTestEnv({ APP_PROTOCOL: 'https', APP_HOST: 'example.com' })),
      createConfig(createTestEnv({ APP_PROTOCOL: 'http', APP_HOST: '127.0.0.1:4173' })),
    ].forEach(({ app }) => {
      assert.deepEqual([app.siteHost, app.siteUrl, app.markerDomain], [app.host, app.url, null]);
    });
  });

  test('puts the site on APP_SITE_HOST with the scheme of APP_PROTOCOL, and the markers on the domain it shares with APP_HOST, whatever the case and the port', () => {
    const { app } = createTestConfig({ env: SITE_TEST_ENV });

    assert.deepEqual(
      [app.host, app.url, app.siteHost, app.siteUrl, app.markerDomain],
      ['app.test', 'https://app.test', 'www.app.test', 'https://www.app.test', 'app.test'],
    );
    assert.equal(createTestConfig({ env: { APP_SITE_HOST: 'WWW.App.Test:8443' } }).app.markerDomain, 'app.test');
  });

  test('puts the markers on no domain for a site on another port of the host of the app: ports do not part cookies', () => {
    const { app } = createConfig(createTestEnv({ APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173', APP_SITE_HOST: 'localhost:5173' }));

    assert.deepEqual([app.siteHost, app.siteUrl, app.markerDomain], ['localhost:5173', 'http://localhost:5173', null]);
  });

  test('listens on loopback by default', () => {
    const config = createConfig(createTestEnv());

    assert.equal(config.app.listen.host, '127.0.0.1');
    assert.equal(Number.isInteger(config.app.listen.port), true);
  });

  test('serves the API docs at /docs, outside the prefixes whose routes must meet the route contract', () => {
    const { app } = createConfig(createTestEnv());

    assert.equal(app.docsPrefix, '/docs');
    [app.apiPrefix, app.healthPrefix].forEach((prefix) => {
      assert.equal(app.docsPrefix === prefix || app.docsPrefix.startsWith(`${prefix}/`), false, prefix);
    });
  });

  test('serves public/ of the repository in dev mode, a folder a test may point elsewhere', () => {
    const { app } = createConfig(createTestEnv());
    const elsewhere = nodePath.join(tmpdir(), 'public');

    assert.equal(app.publicRoot, absPath.public);
    assert.equal(createTestConfig({ app: { publicRoot: elsewhere } }).app.publicRoot, elsewhere);
  });
});

describe('static limits', () => {
  test('PAGINATION and SCHEMA_LIMITS are frozen and hold positive integers only', () => {
    const cases = [
      [PAGINATION, ['defaultLimit', 'maxLimit', 'maxOffset']],
      [SCHEMA_LIMITS, ['textMaxLength', 'listMaxValues']],
    ];

    cases.forEach(([limits, names]) => {
      assert.ok(Object.isFrozen(limits));
      names.forEach((name) => assert.ok(Object.hasOwn(limits, name), name));
      Object.entries(limits).forEach(([name, value]) => assert.ok(Number.isSafeInteger(value) && value > 0, name));
    });
  });

  test('PAGINATION gives a default limit that is not above the maximum one', () => {
    assert.ok(PAGINATION.defaultLimit <= PAGINATION.maxLimit);
  });
});

describe('createTestConfig', () => {
  test('is silent and valid without any .env', () => {
    const config = createTestConfig();

    assert.equal(config.logger.level, 'silent');
    assert.equal(config.logger.isPretty, false);
    assert.equal(config.app.mode, 'prod');
  });

  test('applies env overrides before the config is built and section overrides after', () => {
    const config = createTestConfig({ env: { APP_MODE: 'dev' }, app: { bodyLimit: 10 } });

    assert.equal(config.app.isDev, true);
    assert.equal(config.app.bodyLimit, 10);
    assert.equal(config.logger.isPretty, false);
    assert.ok(isDeepFrozen(config));
  });

  test('merges a section over the defaults of the tests key by key: a log level does not bring the pretty output back', () => {
    const stream = { write() {} };
    const config = createTestConfig({ env: { APP_MODE: 'dev' }, logger: { level: 'info', stream } });

    assert.equal(config.logger.level, 'info');
    assert.equal(config.logger.isPretty, false);
    assert.equal(config.logger.stream, stream);
  });

  test('replaces a nested object of a section whole and still returns a frozen tree', () => {
    const config = createTestConfig({ app: { validation: { maxErrors: 5 } } });

    assert.deepEqual(config.app.validation, { maxErrors: 5 });
    assert.ok(isDeepFrozen(config));
  });

  test('rejects a section the config does not have', () => {
    assert.throws(() => createTestConfig({ unknown: {} }), /no "unknown" section/);
  });

  test('stores the files of a test through the local driver in a folder of its own process under the temporary folder, never in the repository', () => {
    const { storage } = createTestConfig().upload;

    assert.equal(storage.driver, STORAGE_DRIVER.LOCAL);
    assert.deepEqual(storage, { ...createConfig(createTestEnv()).upload.storage, root: PROCESS_UPLOAD_ROOT });
    assert.equal(isInside(tmpdir(), PROCESS_UPLOAD_ROOT), true);
    assert.equal(uuidVersion(PROCESS_UPLOAD_ROOT.slice(-UUID_LENGTH)), UUID_V7);
    assert.equal(isInside(absPath.root, PROCESS_UPLOAD_ROOT), false);
  });

  test('keeps that folder when a test changes another value of the upload section', () => {
    const { upload } = createTestConfig({ upload: { maxActiveFiles: 1 } });

    assert.equal(upload.maxActiveFiles, 1);
    assert.equal(upload.storage.root, PROCESS_UPLOAD_ROOT);
  });
});
