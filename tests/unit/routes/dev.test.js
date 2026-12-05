import { PUSH_MESSAGE_MAX_BYTES, renderNotification } from '#core/notification/render.js';
import { NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { assertRouteContract } from '#core/schema/route.js';
import { TELEGRAM_MAX_LENGTH } from '#core/telegram/bot-api.js';
import { LOCALE } from '#enums/locale.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import useDevRoutes from '#root/src/routes/v1/dev/index.js';
import { describeAnswer, successBody } from '#root/tests/helper/app.js';
import { TEST_ENV } from '#root/tests/helper/config.js';
import {
  DEV_ENV,
  describeRefusal,
  listDeclaredRoutes,
  readDocumentedOperations,
} from '#root/tests/helper/guard.js';
import { buildDownApp, runInApp } from '#root/tests/helper/session.js';
import { mapSeries } from '#utils/async.js';
import { freezeDeep, pick } from '#utils/object.js';
import { escapeRegExp } from '#utils/string.js';
import { isFunction } from '#utils/type.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PUBLIC = Object.freeze({ auth: false });

const DEV_URL = '/api/v1/dev';
const PREVIEW_URL = `${DEV_URL}/notifications`;
const DOCUMENTED_PREVIEW_URL = `${PREVIEW_URL}/{type}`;
const MOVED_PREFIX = '/api/v2/dev';

const TYPES = Object.freeze(Object.values(NOTIFICATION_TYPE));

// The types written for email: the page of the email of another one is a 404.
const EMAIL_TYPES = Object.freeze(TYPES.filter((type) => isFunction(NOTIFICATION_TEMPLATES[type].email)));
const TELEGRAM_TYPES = Object.freeze(TYPES.filter((type) => isFunction(NOTIFICATION_TEMPLATES[type].telegram)));
const PUSH_TYPES = Object.freeze(TYPES.filter((type) => isFunction(NOTIFICATION_TEMPLATES[type].push)));
const CHANNELS = Object.freeze(Object.values(NOTIFICATION_CHANNEL));
const LOCALES = Object.freeze(Object.values(LOCALE));
const HEADLINE_FIELDS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: 'title',
  [NOTIFICATION_CHANNEL.EMAIL]: 'subject',
  [NOTIFICATION_CHANNEL.SMS]: 'text',
  [NOTIFICATION_CHANNEL.TELEGRAM]: 'text',
  [NOTIFICATION_CHANNEL.PUSH]: 'title',
});
const EXAMPLE_CODE = NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_VERIFY_EMAIL].example.secret.code;
const EXAMPLE_PHONE_CODE = NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_VERIFY_PHONE].example.secret.code;

// One segment of UCS-2: the most an SMS in any language holds for the price of one.
const SMS_SEGMENT_LENGTH = 70;
const LINE_SEPARATOR = '\n';

// The last line of a code by SMS names the host of the app: a browser fills the code in there and nowhere else.
const ORIGIN_LINE = `@${TEST_ENV.APP_HOST} #${EXAMPLE_PHONE_CODE}`;

// A Telegram message opens with its title in bold, a link to a page of the site of the app.
const TELEGRAM_TITLE_REGEXP = new RegExp(`^<b><a href="${escapeRegExp(`https://${TEST_ENV.APP_HOST}/`)}[^"]*">[^<]+</a></b>\n\n`);
const PARAGRAPH_SEPARATOR = '\n\n';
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
    sms: renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.SMS,
      payload,
      locale,
    }),
    telegram: renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.TELEGRAM,
      payload,
      locale,
    }),
    push: renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.PUSH,
      payload,
      locale,
    }),
  }));
}

function listCases(types) {
  return types.flatMap((type) => [undefined, ...LOCALES].map((locale) => ({ type, locale })));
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
  test('renders every type from the example of its template in each language, the default one without a language: the web message, the email with its subject, its text and its HTML, the SMS, the Telegram message and the push, without the database and Redis', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const cases = listCases(TYPES);
    const responses = await mapSeries(cases, ({ type, locale }) => getPreview(fastify, type, locale));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json()]),
      responses.map((response, index) => {
        const { type, locale = DEFAULT_LOCALE } = cases[index];

        return [200, successBody(response, renderExample(fastify, type, locale))];
      }),
    );
  });

  test('writes each type in the language it is asked for: a channel of the type is there in every language or in none, its title or subject differs between them, and the document of the email names its language', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const previews = await mapSeries(TYPES, async (type) => mapSeries(LOCALES, async (locale) => (await getPreview(fastify, type, locale)).json().data));

    previews.forEach((messages, index) => {
      const type = TYPES[index];
      const channels = CHANNELS.filter((channel) => messages[0][channel] !== null);

      messages.forEach((message, position) => {
        const label = `${type} ${LOCALES[position]}`;

        assert.deepEqual(CHANNELS.filter((channel) => message[channel] !== null), channels, label);
        if (channels.includes(NOTIFICATION_CHANNEL.EMAIL)) {
          assert.ok(message.email.html.includes(`<html lang="${LOCALES[position]}"`), label);
        }
      });
      channels.forEach((channel) => {
        const field = HEADLINE_FIELDS[channel];

        assert.equal(new Set(messages.map((message) => message[channel][field])).size, LOCALES.length, `${type} ${channel}`);
      });
    });
  });

  test('previews user.verify_email as an email alone, whose code is that of the example of its template and stays out of its subject', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const responses = await mapSeries(LOCALES, (locale) => getPreview(fastify, NOTIFICATION_TYPE.USER_VERIFY_EMAIL, locale));

    responses.forEach((response, index) => {
      const {
        web,
        email,
        sms,
        telegram,
        push,
      } = response.json().data;
      const label = LOCALES[index];

      assert.equal(response.statusCode, 200, label);
      assert.deepEqual([web, sms, telegram, push], [null, null, null, null], label);
      assert.equal(email.text.split(PARAGRAPH_SEPARATOR).includes(EXAMPLE_CODE), true, label);
      assert.match(email.html, new RegExp(`>${EXAMPLE_CODE}</p>`), label);
      assert.equal(email.subject.includes(EXAMPLE_CODE), false, label);
    });
  });

  test('previews user.verify_phone as an SMS alone, of one segment in each language: the code of the example of its template opens it, and its last line binds it to the host of the app', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const responses = await mapSeries(LOCALES, (locale) => getPreview(fastify, NOTIFICATION_TYPE.USER_VERIFY_PHONE, locale));

    responses.forEach((response, index) => {
      const {
        web,
        email,
        sms,
        telegram,
        push,
      } = response.json().data;
      const label = LOCALES[index];

      assert.equal(response.statusCode, 200, label);
      assert.deepEqual([web, email, telegram, push], [null, null, null, null], label);
      assert.equal(sms.text.length <= SMS_SEGMENT_LENGTH, true, `${label}: ${sms.text.length}`);
      assert.equal(sms.text.startsWith(EXAMPLE_PHONE_CODE), true, label);
      assert.equal(sms.text.split(LINE_SEPARATOR).at(-1), ORIGIN_LINE, label);
    });
  });

  test('previews no SMS of a type written without one: the field is null in each language', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const types = TYPES.filter((type) => !isFunction(NOTIFICATION_TEMPLATES[type].sms));
    const previews = await mapSeries(types, (type) => mapSeries(LOCALES, async (locale) => (await getPreview(fastify, type, locale)).json().data.sms));

    assert.notDeepEqual(types, []);
    assert.deepEqual(previews, types.map(() => LOCALES.map(() => null)));
  });

  test('previews the Telegram message of each type written for one in each language, the field "text" alone, within 4096 characters and opening with its title as a link to a page of the site, and null for another type', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const previews = await mapSeries(TYPES, (type) => mapSeries(LOCALES, async (locale) => (await getPreview(fastify, type, locale)).json().data.telegram));
    const written = previews.filter((messages, index) => TELEGRAM_TYPES.includes(TYPES[index])).flat();
    const others = previews.filter((messages, index) => !TELEGRAM_TYPES.includes(TYPES[index])).flat();

    assert.deepEqual(TELEGRAM_TYPES, [
      NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
      NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
      NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
      NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
      NOTIFICATION_TYPE.USER_API_KEY_CREATED,
    ]);
    written.forEach((message) => {
      assert.deepEqual(Object.keys(message), ['text'], message.text);
      assert.ok(message.text.length <= TELEGRAM_MAX_LENGTH, message.text);
      assert.match(message.text, TELEGRAM_TITLE_REGEXP);
    });
    assert.notDeepEqual(others, []);
    assert.deepEqual(others, others.map(() => null));
  });

  test(`previews the push of each type written for one in each language, a title, a body and a path of the site, within ${PUSH_MESSAGE_MAX_BYTES} bytes of JSON, and null for another type`, async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const previews = await mapSeries(TYPES, (type) => mapSeries(LOCALES, async (locale) => (await getPreview(fastify, type, locale)).json().data.push));
    const written = previews.filter((messages, index) => PUSH_TYPES.includes(TYPES[index])).flat();
    const others = previews.filter((messages, index) => !PUSH_TYPES.includes(TYPES[index])).flat();

    assert.deepEqual(PUSH_TYPES, TELEGRAM_TYPES);
    written.forEach((message) => {
      assert.deepEqual(Object.keys(message), ['title', 'body', 'url'], message.title);
      assert.ok(Buffer.byteLength(JSON.stringify(message)) <= PUSH_MESSAGE_MAX_BYTES, message.title);
      assert.equal(message.url.startsWith('/'), true, message.title);
    });
    assert.notDeepEqual(others, []);
    assert.deepEqual(others, others.map(() => null));
  });

  test('previews user.email_changed on every channel: the inbox and the Telegram message name the new address of the example, the email masks it, the push leaves it out', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const { email: newEmail } = NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_EMAIL_CHANGED].example;
    const response = await getPreview(fastify, NOTIFICATION_TYPE.USER_EMAIL_CHANGED);
    const {
      web,
      email,
      telegram,
      push,
    } = response.json().data;

    assert.equal(response.statusCode, 200);
    assert.equal(web.body.includes(newEmail), true);
    assert.equal(telegram.text.includes(newEmail), true);
    assert.equal([email.subject, email.text, email.html].some((part) => part.includes(newEmail)), false);
    assert.equal(JSON.stringify(push).includes(newEmail), false);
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
  test('answers the email of every type written for email as a page of HTML in UTF-8: the whole document the preview gives, in the language asked for', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const cases = listCases(EMAIL_TYPES);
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

  test('answers the JSON envelope of 404 to the email of a type written without one: for the inbox alone or for SMS alone', async (t) => {
    const fastify = await buildDownApp(t, { env: DEV_ENV });
    const types = [NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE, NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE, NOTIFICATION_TYPE.USER_VERIFY_PHONE];
    const responses = await mapSeries(types, (type) => getEmail(fastify, type));

    assert.deepEqual(
      responses.map((response) => describeAnswer(response)),
      responses.map((response) => describeRefusal(response, NOT_FOUND)),
    );
  });
});

describe('routes of dev mode: what they say', () => {
  test('the spec documents both under the tag Dev, without a security requirement: the type in the path, the language in the query, the preview as JSON with its data, an SMS of one segment, a Telegram message of 4096 characters at most and a push, or null, among it, and the email as text/html', async (t) => {
    const operations = await readDocumentedOperations(t, DEV_URL);
    const parameters = [['query', 'locale', false], ['path', 'type', true]];
    const { properties } = operations[0][1].responses['200'].content[MEDIA_TYPE.JSON].schema.properties.data;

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
    assert.deepEqual(Object.keys(properties), ['type', 'locale', 'web', 'email', 'sms', 'telegram', 'push']);
    assert.deepEqual([properties.sms.type, properties.telegram.type, properties.push.type], [['object', 'null'], ['object', 'null'], ['object', 'null']]);
    assert.deepEqual(Object.keys(properties.push.properties), ['title', 'body', 'url']);
    assert.deepEqual(pick(properties.sms.properties.text, ['type', 'maxLength']), { type: 'string', maxLength: SMS_SEGMENT_LENGTH });
    assert.deepEqual(pick(properties.telegram.properties.text, ['type', 'maxLength']), { type: 'string', maxLength: TELEGRAM_MAX_LENGTH });
    assert.deepEqual(operations[1][1].responses['200'].content[MEDIA_TYPE.HTML].schema, { type: 'string' });
  });
});
