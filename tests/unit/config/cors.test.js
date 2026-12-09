import { createConfig } from '#config/index.js';
import { HEADER } from '#enums/header.js';
import { createTestConfig, createTestEnv, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToWholeSeconds } from '#utils/date.js';
import { readRequestOrigin } from '#utils/header.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CREDENTIAL_HEADERS = Object.freeze([HEADER.AUTHORIZATION, HEADER.COOKIE, HEADER.SET_COOKIE]);

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

function readError(env) {
  try {
    buildConfig(env);
  } catch (error) {
    return error.message;
  }

  return '';
}

describe('config.cors', () => {
  test('allows the origin of the app alone without APP_CORS_ORIGINS, in lower case and frozen', () => {
    const { cors } = buildConfig({ APP_HOST: 'App.Example.COM:8443' });

    assert.deepEqual(cors.allowedOrigins, ['https://app.example.com:8443']);
    assert.deepEqual(createTestConfig().cors.allowedOrigins, ['https://app.test']);
    assert.ok(isDeepFrozen(cors));
  });

  test('allows the Origin a browser sends from the address of the app, a default port written in APP_HOST included', () => {
    [
      { APP_PROTOCOL: 'https', APP_HOST: 'App.Example.COM' },
      { APP_PROTOCOL: 'https', APP_HOST: 'app.example.com:8443' },
      { APP_PROTOCOL: 'https', APP_HOST: 'app.example.com:443' },
      { APP_PROTOCOL: 'http', APP_HOST: 'localhost:80' },
    ].forEach((env) => {
      const { app, cors } = buildConfig(env);
      const origin = readRequestOrigin({ origin: app.url });

      assert.ok(cors.allowedOrigins.includes(origin), `Origin ${app.url} reads as "${origin}", not in ${JSON.stringify(cors.allowedOrigins)}`);
    });
  });

  test('adds the origins of APP_CORS_ORIGINS as a browser writes them, once each, after that of the app', () => {
    const { cors } = buildConfig({
      APP_PROTOCOL: 'http',
      APP_HOST: 'localhost:4173',
      APP_CORS_ORIGINS: ' HTTP://Localhost:5173/ , https://admin.example.com:443,http://localhost:4173,, http://[::1]:5173',
    });

    assert.deepEqual(cors.allowedOrigins, [
      'http://localhost:4173',
      'http://localhost:5173',
      'https://admin.example.com',
      'http://[::1]:5173',
    ]);
  });

  test('allows the origin of the site after that of the app and before those of APP_CORS_ORIGINS', () => {
    const { cors } = buildConfig({ ...SITE_TEST_ENV, APP_CORS_ORIGINS: 'http://localhost:5173, https://admin.app.test' });

    assert.deepEqual(cors.allowedOrigins, ['https://app.test', 'https://www.app.test', 'http://localhost:5173', 'https://admin.app.test']);
  });

  test('allows the site once, when APP_CORS_ORIGINS names it too or when it is the host of the app', () => {
    const { cors } = buildConfig({ ...SITE_TEST_ENV, APP_CORS_ORIGINS: 'https://admin.app.test, HTTPS://WWW.App.Test/' });

    assert.deepEqual(cors.allowedOrigins, ['https://app.test', 'https://www.app.test', 'https://admin.app.test']);
    ['app.test', 'APP.TEST:443'].forEach((siteHost) => {
      assert.deepEqual(buildConfig({ APP_SITE_HOST: siteHost }).cors.allowedOrigins, ['https://app.test'], siteHost);
    });
  });

  test('leaves a default port written in APP_SITE_HOST out of the origin of the site, as in APP_HOST, and keeps any other', () => {
    [
      [{ APP_SITE_HOST: 'www.app.test:443' }, ['https://app.test', 'https://www.app.test']],
      [{ APP_SITE_HOST: 'www.app.test:8443' }, ['https://app.test', 'https://www.app.test:8443']],
      [{ APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173', APP_SITE_HOST: 'localhost:80' }, ['http://localhost:4173', 'http://localhost']],
    ].forEach(([env, origins]) => {
      assert.deepEqual(buildConfig(env).cors.allowedOrigins, origins, env.APP_SITE_HOST);
    });
  });

  test('refuses an item of APP_CORS_ORIGINS that is no origin: a path, a query, a fragment, credentials, another scheme, a bare host', () => {
    [
      'http://localhost:5173/app',
      'http://localhost:5173/?a=1',
      'http://localhost:5173/#top',
      'http://user:pass@localhost:5173',
      'ftp://localhost:5173',
      'localhost:5173',
      'https://app.example.com, null',
    ].forEach((value) => {
      assert.match(readError({ APP_CORS_ORIGINS: value }), /APP_CORS_ORIGINS must match format "origin-list"/, value);
    });
  });

  test('lets a page of another origin read x-request-id and retry-after of the core, and never a header that carries a credential', () => {
    const { exposedHeaders } = buildConfig().cors;

    assert.partialDeepStrictEqual(exposedHeaders, [HEADER.REQUEST_ID, HEADER.RETRY_AFTER]);
    assert.deepEqual(exposedHeaders.filter((header) => CREDENTIAL_HEADERS.includes(header.toLowerCase())), []);
  });

  test('gives a preflight a lifetime of whole seconds above zero', () => {
    assert.ok(convertStringToWholeSeconds(buildConfig().cors.preflightMaxAge) > 0);
  });
});
