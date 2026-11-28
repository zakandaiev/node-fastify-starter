import { renderNotification } from '#core/notification/render.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { assertRouteContract } from '#core/schema/route.js';
import { LOCALE } from '#enums/locale.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import useDevRoutes from '#root/src/routes/v1/dev/index.js';
import { describeAnswer, successBody } from '#root/tests/helper/app.js';
import {
  DEV_ENV,
  describeRefusal,
  listDeclaredRoutes,
  readDocumentedOperations,
} from '#root/tests/helper/guard.js';
import { buildDownApp, runInApp } from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { freezeDeep, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PUBLIC = Object.freeze({ auth: false });

const DEV_URL = '/api/v1/dev';
const PREVIEW_URL = `${DEV_URL}/notifications`;
const DOCUMENTED_PREVIEW_URL = `${PREVIEW_URL}/{type}`;
const MOVED_PREFIX = '/api/v2/dev';

const TYPES = Object.freeze(Object.values(NOTIFICATION_TYPE));
const LOCALES = Object.freeze(Object.values(LOCALE));
const DEFAULT_LOCALE = LOCALE.EN;
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const DOCTYPE = '<!DOCTYPE html>';

const NOT_FOUND = Object.freeze({ statusCode: 404, code: 'NOT_FOUND_ERROR', message: 'Not found' });

// What no template is written for: an unknown type, a known one in other letters and a key every object has.
const UNKNOWN_TYPES = Object.freeze(['user.unknown', 'USER.WELCOME', 'constructor']);
const UNKNOWN_LOCALE = 'de';

const VALIDATION_FIELDS = Object.freeze(['column', 'columnValue', 'operator', 'operatorValue']);
const LOCALE_REFUSAL = freezeDeep([422, 'VALIDATION_ERROR', [{
  column: 'locale',
  columnValue: UNKNOWN_LOCALE,
  operator: 'enum',
  operatorValue: LOCALES,
}]]);

function toQuery(locale) {
  return locale === undefined
    ? ''
    : `?locale=${locale}`;
}

function getPreview(fastify, type, locale) {
  return fastify.inject(`${PREVIEW_URL}/${type}${toQuery(locale)}`);
}

function getEmail(fastify, type, locale, method = 'GET') {
  return fastify.inject({ method, url: `${PREVIEW_URL}/${type}/email${toQuery(locale)}` });
}

// The example of the template rendered by the core in the context of the app, as the route renders it.
function renderExample(fastify, type, locale) {
  const payload = NOTIFICATION_TEMPLATES[type].example;

  return runInApp(fastify, () => ({
    type,
    locale,
    web: renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.WEB,
      payload,
      locale,
    }),
    email: renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.EMAIL,
      payload,
      locale,
    }),
  }));
}

function listCases() {
  return TYPES.flatMap((type) => [undefined, ...LOCALES].map((locale) => ({ type, locale })));
}

// Dev mode adds the rule of the schema to each entry: the test reads what every mode answers.
function readValidation(response) {
  const { code, validation } = response.json();

  return [response.statusCode, code, validation.map((entry) => pick(entry, VALIDATION_FIELDS))];
}

describe('routes of dev mode: where they are', () => {
  test('in prod mode the folder declares no route, and both paths of every type are the 404 of an unknown path', async (t) => {
    const fastify = await buildDownApp(t);
    const routes = await listDeclaredRoutes(fastify, useDevRoutes, MOVED_PREFIX);
    const responses = await mapSeries(TYPES, async (type) => [await getPreview(fastify, type), await getEmail(fastify, type)]);

    assert.deepEqual(routes, []);
    assert.deepEqual(
      responses.flat().map((response) => describeAnswer(response)),
      responses.flat().map((response) => describeRefusal(response, NOT_FOUND)),
    );
  });

  test('in dev mode the folder declares a public preview and a public email of a notification, each with its HEAD twin, both by the contract', async (t) => {
    const routes = await listDeclaredRoutes(await buildDownApp(t, { env: DEV_ENV }), useDevRoutes, MOVED_PREFIX);

    assert.deepEqual(routes.map(({ method, url, security }) => [method, url, security]), [
      ['GET', `${MOVED_PREFIX}/notifications/:type`, PUBLIC],
      ['HEAD', `${MOVED_PREFIX}/notifications/:type`, PUBLIC],
      ['GET', `${MOVED_PREFIX}/notifications/:type/email`, PUBLIC],
      ['HEAD', `${MOVED_PREFIX}/notifications/:type/email`, PUBLIC],
    ]);
    routes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });
});

describe('GET /api/v1/dev/notifications/:type', () => {
  test('renders every type from the example of its template in each language, the default one without a language: the web message, and the email with its subject, its text and its HTML, without the database and Redis', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const cases = listCases();
    const responses = await mapSeries(cases, ({ type, locale }) => getPreview(fastify, type, locale));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json()]),
      responses.map((response, index) => {
        const { type, locale = DEFAULT_LOCALE } = cases[index];

        return [200, successBody(response, renderExample(fastify, type, locale))];
      }),
    );
  });

  test('writes each type in the language it is asked for: the texts of the two languages differ, and the document of the email names its language', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const previews = await mapSeries(TYPES, async (type) => mapSeries(LOCALES, async (locale) => (await getPreview(fastify, type, locale)).json().data));

    previews.forEach(([english, ukrainian]) => {
      assert.notEqual(english.web.title, ukrainian.web.title);
      assert.notEqual(english.email.subject, ukrainian.email.subject);
      assert.ok(english.email.html.includes('<html lang="en"'));
      assert.ok(ukrainian.email.html.includes('<html lang="uk"'));
    });
  });

  test('answers 404 to a type no template is written for and 422 to a language no template is written in', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const unknown = await mapSeries(UNKNOWN_TYPES, (type) => getPreview(fastify, type));
    const [wrongLocale] = await mapSeries([NOTIFICATION_TYPE.USER_WELCOME], (type) => getPreview(fastify, type, UNKNOWN_LOCALE));

    assert.deepEqual(
      unknown.map((response) => describeAnswer(response)),
      unknown.map((response) => describeRefusal(response, NOT_FOUND)),
    );
    assert.deepEqual(readValidation(wrongLocale), LOCALE_REFUSAL);
  });
});

describe('GET /api/v1/dev/notifications/:type/email', () => {
  test('answers the email of every type as a page of HTML in UTF-8: the whole document the preview gives, in the language asked for', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const cases = listCases();
    const responses = await mapSeries(cases, ({ type, locale }) => getEmail(fastify, type, locale));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.headers['content-type'], response.body]),
      cases.map(({ type, locale = DEFAULT_LOCALE }) => [200, HTML_CONTENT_TYPE, renderExample(fastify, type, locale).email.html]),
    );
    responses.forEach((response) => assert.ok(response.body.startsWith(DOCTYPE), response.body.slice(0, DOCTYPE.length)));
  });

  test('answers HEAD with the headers of the page and no body', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const response = await getEmail(fastify, NOTIFICATION_TYPE.USER_IDENTITY_LINKED, LOCALE.UK, 'HEAD');

    assert.deepEqual([response.statusCode, response.headers['content-type'], response.body], [200, HTML_CONTENT_TYPE, '']);
  });

  test('answers the JSON envelope of 404 to a type no template is written for and of 422 to a language no template is written in', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const unknown = await mapSeries(UNKNOWN_TYPES, (type) => getEmail(fastify, type));
    const wrongLocale = await getEmail(fastify, NOTIFICATION_TYPE.USER_WELCOME, UNKNOWN_LOCALE);

    assert.deepEqual(
      unknown.map((response) => describeAnswer(response)),
      unknown.map((response) => describeRefusal(response, NOT_FOUND)),
    );
    assert.deepEqual(readValidation(wrongLocale), LOCALE_REFUSAL);
  });
});

describe('routes of dev mode: what they say', () => {
  test('the spec documents both under the tag Dev, without a security requirement: the type in the path, the language in the query, the preview as JSON with its data and the email as text/html', async (t) => {
    const operations = await readDocumentedOperations(t, DEV_URL);
    const parameters = [['query', 'locale', false], ['path', 'type', true]];

    assert.deepEqual(operations.map(([name, operation]) => [
      name,
      operation.tags,
      operation.security,
      operation.parameters.map((parameter) => [parameter.in, parameter.name, parameter.required]),
      Object.keys(operation.responses['200'].content),
    ]), [
      [`GET ${DOCUMENTED_PREVIEW_URL}`, ['Dev'], undefined, parameters, [MEDIA_TYPE.JSON]],
      [`GET ${DOCUMENTED_PREVIEW_URL}/email`, ['Dev'], undefined, parameters, [MEDIA_TYPE.HTML]],
    ]);
    assert.deepEqual(
      pick(operations[0][1].parameters.find(({ name }) => name === 'type').schema, ['enum']),
      { enum: Object.keys(NOTIFICATION_TEMPLATES) },
    );
    assert.deepEqual(Object.keys(operations[0][1].responses['200'].content[MEDIA_TYPE.JSON].schema.properties.data.properties), ['type', 'locale', 'web', 'email']);
    assert.deepEqual(operations[1][1].responses['200'].content[MEDIA_TYPE.HTML].schema, { type: 'string' });
  });
});
