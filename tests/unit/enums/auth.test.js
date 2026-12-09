import { createOauthConfig } from '#config/oauth.js';
import { writeAudit } from '#core/audit/index.js';
import { assertOauthConfig, findProvider } from '#core/auth/oauth/provider.js';
import { createContext, runInContext } from '#core/context/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { AUTH_ROUTE } from '#enums/auth-route.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { COOKIE } from '#enums/cookie.js';
import { GROUP_SLUG } from '#enums/group.js';
import { IDENTITY_LINK_REASON } from '#enums/identity-link-reason.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import {
  SCOPE,
  SCOPE_ACTION_CODES,
  SCOPE_ALL,
  SCOPE_CATALOG,
  SCOPE_CODES,
  SCOPE_SEPARATOR,
  SCOPE_WILDCARD,
} from '#enums/scope.js';
import { TOKEN_TYPE } from '#enums/token-type.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { withProvider } from '#root/tests/helper/oauth.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ACTION_COLUMN_LENGTH = 64;

const SCOPE_CODE_REGEXP = /^[a-z]+(?:-[a-z]+)*:(?:[a-z]+(?:-[a-z]+)*|\*)$/;
const CATALOG_ENTRY_KEYS = Object.freeze(['code', 'name', 'description']);
const CATALOG_CODES = Object.freeze(SCOPE_CATALOG.map(({ code }) => code));

const NO_TRANSACTION_MESSAGE = 'writeAudit({ action, entityType, entityId, actorId, meta, request }) runs inside withTransaction(), with the action it records';
const RESPONSE_MODE_MESSAGE = 'config.oauth provider "google" requires responseMode, when it is given, to be one of: form_post';

const context = createContext({ config: {}, log: {} });
const OAUTH_CONFIG = createOauthConfig({});

function refuseRecord(action) {
  return rejectionOf(runInContext(context, () => writeAudit({ action })));
}

function checkResponseMode(responseMode) {
  const google = findProvider(OAUTH_CONFIG, 'google');

  return assertOauthConfig({ ...OAUTH_CONFIG, providers: withProvider(OAUTH_CONFIG.providers, { ...google, responseMode }) });
}

describe('COOKIE', () => {
  test('names the cookies, those of the core among them: of the two tokens, of their two markers and of a sign-in on its way through a provider, the name a provider posts beside its code included', () => {
    assert.partialDeepStrictEqual(COOKIE, {
      ACCESS_TOKEN: 'accessToken',
      REFRESH_TOKEN: 'refreshToken',
      HAS_SESSION: 'hasSession',
      HAS_ACCESS: 'hasAccess',
      OAUTH_STATE: 'oauthState',
      OAUTH_REDIRECT: 'oauthRedirect',
      OAUTH_USER: 'oauthUser',
    });
    assert.ok(Object.isFrozen(COOKIE));
  });
});

describe('TOKEN_TYPE', () => {
  test('names the two kinds of tokens, each name being its value in upper case', () => {
    assert.deepEqual(Object.values(TOKEN_TYPE), ['access', 'refresh']);
    assert.ok(Object.isFrozen(TOKEN_TYPE));
    Object.entries(TOKEN_TYPE).forEach(([name, type]) => assert.equal(name, type.toUpperCase()));
  });
});

describe('AUDIT_ACTION', () => {
  test('names the actions of audit_logs, those of the core among them, each name being its action in upper case with an underscore for the dot', () => {
    assert.partialDeepStrictEqual(AUDIT_ACTION, {
      GROUP_CREATE: 'group.create',
      GROUP_UPDATE: 'group.update',
      GROUP_DELETE: 'group.delete',
      SESSION_REFRESH_REPLAY: 'session.refresh_replay',
      USER_UPDATE: 'user.update',
      USER_BLOCK: 'user.block',
      USER_UNBLOCK: 'user.unblock',
      USER_DELETE: 'user.delete',
      USER_GROUP_GRANT: 'user.group_grant',
      USER_GROUP_REVOKE: 'user.group_revoke',
      USER_IDENTITY_LINK: 'user.identity_link',
      USER_CONTACT_CONFIRM: 'user.contact_confirm',
      USER_CONTACT_REMOVE: 'user.contact_remove',
      API_KEY_CREATE: 'api_key.create',
      API_KEY_REVOKE: 'api_key.revoke',
    });
    assert.ok(Object.isFrozen(AUDIT_ACTION));
    Object.entries(AUDIT_ACTION).forEach(([name, action]) => assert.equal(name, action.replaceAll('.', '_').toUpperCase()));
  });

  test('every action is one writeAudit() takes and its column holds', async () => {
    const actions = Object.values(AUDIT_ACTION);
    const errors = await Promise.all(actions.map((action) => refuseRecord(action)));
    const wrongError = await refuseRecord('SESSION_REFRESH_REPLAY');

    assert.deepEqual(errors.map((error) => error.message), actions.map(() => NO_TRANSACTION_MESSAGE));
    assert.equal(wrongError.name, 'TypeError');
    actions.forEach((action) => assert.ok(action.length <= ACTION_COLUMN_LENGTH, action));
  });
});

describe('SCOPE_ALL', () => {
  test('is the one scope that stands for every other', () => {
    assert.equal(SCOPE_ALL, '*');
  });
});

describe('SCOPE_SEPARATOR', () => {
  test('parts the resource of a scope from its action', () => {
    assert.equal(SCOPE_SEPARATOR, ':');
  });
});

describe('SCOPE_WILDCARD', () => {
  test('is the separator and "*": the end of the scope that grants every action of its resource', () => {
    assert.equal(SCOPE_WILDCARD, ':*');
    assert.equal(SCOPE_WILDCARD, `${SCOPE_SEPARATOR}${SCOPE_ALL}`);
  });
});

describe('SCOPE', () => {
  test('names the scopes, those of the core among them, each name being its code in upper case with an underscore for the separator and ALL for "*"', () => {
    assert.partialDeepStrictEqual(SCOPE, {
      GROUPS_ALL: 'groups:*',
      GROUPS_READ: 'groups:read',
      GROUPS_MANAGE: 'groups:manage',
      USERS_ALL: 'users:*',
      USERS_READ: 'users:read',
      USERS_MANAGE: 'users:manage',
    });
    assert.ok(Object.isFrozen(SCOPE));
    Object.entries(SCOPE).forEach(([name, code]) => {
      assert.equal(name, code.replace(SCOPE_WILDCARD, `${SCOPE_SEPARATOR}ALL`).replaceAll(SCOPE_SEPARATOR, '_').toUpperCase());
    });
  });

  test('holds exactly the codes of the catalog, and not "*"', () => {
    assert.deepEqual(Object.values(SCOPE).toSorted(), CATALOG_CODES.toSorted());
    assert.equal(Object.values(SCOPE).includes(SCOPE_ALL), false);
  });
});

describe('SCOPE_CATALOG', () => {
  test('is frozen together with its entries', () => {
    assert.ok(isDeepFrozen(SCOPE_CATALOG));
  });

  test('lists the scopes of the core in their order: by resource, the wildcard of each first', () => {
    assert.partialDeepStrictEqual(CATALOG_CODES, [
      SCOPE.GROUPS_ALL,
      SCOPE.GROUPS_READ,
      SCOPE.GROUPS_MANAGE,
      SCOPE.USERS_ALL,
      SCOPE.USERS_READ,
      SCOPE.USERS_MANAGE,
    ]);
  });

  test('gives every scope a code in lower case: a resource and an action, or a resource and "*"', () => {
    CATALOG_CODES.forEach((code) => assert.match(code, SCOPE_CODE_REGEXP));
  });

  test('lists each code once, and never "*": full access is the flag of a group, not a scope of the catalog', () => {
    assert.equal(new Set(CATALOG_CODES).size, CATALOG_CODES.length);
    assert.equal(CATALOG_CODES.includes(SCOPE_ALL), false);
  });

  test('has the wildcard of a resource only beside an action of that resource', () => {
    const wildcards = CATALOG_CODES.filter((code) => code.endsWith(SCOPE_WILDCARD));
    const actions = CATALOG_CODES.filter((code) => !code.endsWith(SCOPE_WILDCARD));

    assert.notDeepEqual(wildcards, []);
    wildcards.forEach((wildcard) => {
      const resource = wildcard.slice(0, -SCOPE_WILDCARD.length);

      assert.ok(actions.some((action) => action.startsWith(`${resource}${SCOPE_SEPARATOR}`)), wildcard);
    });
  });

  test('describes every scope by its code, a name and a description, the last two for a fallback the frontend translates by the code', () => {
    SCOPE_CATALOG.forEach((entry) => {
      assert.deepEqual(Object.keys(entry), CATALOG_ENTRY_KEYS, entry.code);
      [entry.name, entry.description].forEach((text) => {
        assert.equal(typeof text, 'string', entry.code);
        assert.notEqual(text.trim(), '', entry.code);
      });
    });
  });
});

describe('SCOPE_CODES', () => {
  test('is frozen and lists the codes of the catalog in the order of the catalog', () => {
    assert.ok(Object.isFrozen(SCOPE_CODES));
    assert.deepEqual(SCOPE_CODES, CATALOG_CODES);
  });
});

describe('SCOPE_ACTION_CODES', () => {
  test('is frozen and lists the actions of the catalog in its order, no wildcard of a resource and not "*": what a route requires and an API key holds', () => {
    assert.ok(Object.isFrozen(SCOPE_ACTION_CODES));
    assert.deepEqual(SCOPE_ACTION_CODES, CATALOG_CODES.filter((code) => !code.endsWith(SCOPE_WILDCARD)));
  });
});

describe('GROUP_SLUG', () => {
  test('names the group the seed creates and the code grants by its slug: the one of the administrators', () => {
    assert.deepEqual(GROUP_SLUG, { ADMIN: 'admin' });
    assert.ok(Object.isFrozen(GROUP_SLUG));
  });
});

describe('AUTH_ROUTE', () => {
  test('names the routes of the auth folder that are no provider\'s, each name being its segment in upper case', () => {
    assert.deepEqual(AUTH_ROUTE, {
      ME: 'me',
      PROVIDERS: 'providers',
      REFRESH: 'refresh',
      LOGOUT: 'logout',
      LOGIN_DEV: 'login-dev',
      TOKEN: 'token',
    });
    assert.ok(Object.isFrozen(AUTH_ROUTE));
    Object.entries(AUTH_ROUTE).forEach(([name, segment]) => assert.equal(name, segment.replaceAll('-', '_').toUpperCase()));
  });
});

describe('IDENTITY_LINK_REASON', () => {
  test('names how the record of an identity linked to an account says it was found: by a verified email, or by its user', () => {
    assert.deepEqual(IDENTITY_LINK_REASON, { EMAIL: 'email', LINK: 'link' });
    assert.ok(Object.isFrozen(IDENTITY_LINK_REASON));
  });
});

describe('CLIENT_AUTHENTICATION', () => {
  test('names the two ways a client proves itself to a token endpoint, in the words of OpenID Connect', () => {
    assert.deepEqual(CLIENT_AUTHENTICATION, { POST: 'client_secret_post', BASIC: 'client_secret_basic' });
    assert.ok(Object.isFrozen(CLIENT_AUTHENTICATION));
  });
});

describe('RESPONSE_MODE', () => {
  test('names the one way of answering a record may ask its provider for, a form the page of the provider posts to the callback, in the words of OAuth 2.0, the name being its value in upper case', () => {
    assert.deepEqual(RESPONSE_MODE, { FORM_POST: 'form_post' });
    assert.ok(Object.isFrozen(RESPONSE_MODE));
    Object.entries(RESPONSE_MODE).forEach(([name, mode]) => assert.equal(name, mode.toUpperCase()));
  });

  test('every mode is one the record of a provider may name, and the start check of the providers refuses another with a TypeError', () => {
    Object.values(RESPONSE_MODE).forEach((mode) => assert.equal(checkResponseMode(mode), true, mode));
    ['query', 'fragment', 'FORM_POST', '', null].forEach((mode) => {
      assert.throws(() => checkResponseMode(mode), { name: 'TypeError', message: RESPONSE_MODE_MESSAGE }, String(mode));
    });
  });
});
