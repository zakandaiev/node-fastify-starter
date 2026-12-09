import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { toSiteUrl } from '#core/notification/link.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONFIG = createTestConfig();
const SITE_URL = 'https://app.test';

const FRONTEND_CONFIG = createTestConfig({ env: SITE_TEST_ENV });
const FRONTEND_URL = 'https://www.app.test';

function run(fn, config = CONFIG) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

describe('toSiteUrl()', () => {
  test('joins a path of the site to the address of the app', () => {
    run(() => {
      assert.equal(toSiteUrl('/'), `${SITE_URL}/`);
      assert.equal(toSiteUrl('/settings/sessions'), `${SITE_URL}/settings/sessions`);
      assert.equal(toSiteUrl('/search?q=a&page=2#top'), `${SITE_URL}/search?q=a&page=2#top`);
    });
  });

  test('joins a path to the address of the frontend under APP_SITE_HOST, not to that of the API', () => {
    run(() => {
      assert.equal(toSiteUrl('/'), `${FRONTEND_URL}/`);
      assert.equal(toSiteUrl('/settings/sessions'), `${FRONTEND_URL}/settings/sessions`);
    }, FRONTEND_CONFIG);
  });

  test('refuses what would lead off the site or is no path', () => {
    run(() => {
      ['https://evil.test/', '//evil.test', '/\\evil.test', 'settings', '', '/a b', '/../admin', null, 42].forEach((path) => {
        assert.throws(() => toSiteUrl(path), TypeError, String(path));
      });
    });
  });
});
