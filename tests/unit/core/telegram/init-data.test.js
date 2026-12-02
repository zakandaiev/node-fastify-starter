import { SCHEMA_LIMITS } from '#config/schema.js';
import { readInitData } from '#core/telegram/init-data.js';
import { typeErrorOf } from '#root/tests/helper/error.js';
import { signInitData, TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { convertStringToSeconds, nowUtc, toUnixSeconds } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const BOT_TOKEN = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN;
const OTHER_BOT_TOKEN = '123456789:another-bot_token-of-the-test';

const OPTIONS = Object.freeze({ botToken: BOT_TOKEN, maxAge: '1h', clockSkew: '1m' });
const MAX_AGE_SECONDS = convertStringToSeconds(OPTIONS.maxAge);
const CLOCK_SKEW_SECONDS = convertStringToSeconds(OPTIONS.clockSkew);
const WIDER_CLOCK_SKEW = '3m';

// An auth_date set against a bound of now stays this far from it: a slow run must not carry it over.
const MARGIN_SECONDS = 60;

// A published example of initData, with the token of the bot that signed it.
const SAMPLE = Object.freeze({
  botToken: '5768337691:AAH5YkoiEuPk8-FZa32hStHTqXiLPtAEhx8',
  initData: 'query_id=AAHdF6IQAAAAAN0XohDhrOrc&user=%7B%22id%22%3A279058397%2C%22first_name%22%3A%22Vladislav%22%2C%22last_name%22%3A%22Kibenko%22%2C%22username%22%3A%22vdkfrost%22%2C%22language_code%22%3A%22ru%22%2C%22is_premium%22%3Atrue%7D&auth_date=1662771648&hash=c501b71e775f74ce10e377dea85a7ea24ecd640b223ea86dfe453e0eaed2e2b2',
  user: Object.freeze({
    id: 279058397,
    first_name: 'Vladislav',
    last_name: 'Kibenko',
    username: 'vdkfrost',
    language_code: 'ru',
    is_premium: true,
  }),
});
const SAMPLE_MARGIN = '1d';

const USER = Object.freeze({
  id: 777000111,
  first_name: 'Anna',
  last_name: 'Kovalenko',
  username: 'anna_k',
  language_code: 'uk',
  photo_url: 'https://t.me/i/userpic/320/anna.jpg',
});
const OTHER_USER_ID = 777000222;

const QUERY_ID = 'AAHdF6IQAAAAAN0XohDtest';
const THIRD_PARTY_SIGNATURE = 'third-party_signature-of_telegram';

// What a Mini App gets back from requestContact: signed as initData is, with a contact in place of the user.
const CONTACT = Object.freeze({ user_id: USER.id, phone_number: '380990000000', first_name: 'Anna' });

const NOT_JSON = 'not json';
const FILLER = 'x';
const LINE_SEPARATOR = '\n';

const SIGNATURE_MESSAGE = 'readInitData(initData, { botToken, maxAge, clockSkew }) requires the token of the bot, and maxAge and clockSkew, durations above zero';

function nowSeconds() {
  return toUnixSeconds(nowUtc());
}

// Back to the example whatever the date of the run, with a margin.
function readSampleMaxAge() {
  return `${nowSeconds() - Number(readField(SAMPLE.initData, 'auth_date')) + convertStringToSeconds(SAMPLE_MARGIN)}s`;
}

function read(initData, options = {}) {
  return readInitData(initData, { ...OPTIONS, ...options });
}

function readFailedCheck(initData, options) {
  return read(initData, options).failedCheck;
}

function refusedAs(failedCheck) {
  return { user: null, failedCheck };
}

function passedWith(user) {
  return { user, failedCheck: null };
}

function readField(initData, name) {
  return new URLSearchParams(initData).get(name);
}

function withField(initData, name, value) {
  const params = new URLSearchParams(initData);

  params.set(name, value);

  return params.toString();
}

function withoutField(initData, name) {
  const params = new URLSearchParams(initData);

  params.delete(name);

  return params.toString();
}

function withFieldAgain(initData, name, value = readField(initData, name)) {
  const params = new URLSearchParams(initData);

  params.append(name, value);

  return params.toString();
}

function signAt(authDate, fields = { user: USER }) {
  return signInitData({ ...fields, auth_date: String(authDate) });
}

// signInitData() writes the user as JSON. Its hash covers the check string alone, a field a line: an auth_date that ends
// in the line of the user gives the check string of both fields, and so their hash.
function signRawUser(rawUser) {
  const authDate = String(nowSeconds());
  const hash = readField(signInitData({ auth_date: `${authDate}${LINE_SEPARATOR}user=${rawUser}` }), 'hash');

  return new URLSearchParams({ auth_date: authDate, user: rawUser, hash }).toString();
}

describe('readInitData: initData that passes', () => {
  test('takes the published example with the token of its bot and a maxAge that reaches back to 2022, and refuses it as "auth-date" with one of an hour', () => {
    const options = { botToken: SAMPLE.botToken };

    assert.deepEqual(read(SAMPLE.initData, { ...options, maxAge: readSampleMaxAge() }), passedWith(SAMPLE.user));
    assert.deepEqual(read(SAMPLE.initData, options), refusedAs('auth-date'));
  });

  test('gives the user of fresh initData signed by the token of the bot, parsed from its JSON', () => {
    assert.deepEqual(read(signInitData({ user: USER })), passedWith(USER));
  });

  test('signs every field but the hash: a third-party signature and any other field pass as they came, and a change of any of them is "signature"', () => {
    const initData = signInitData({
      user: USER,
      query_id: QUERY_ID,
      signature: THIRD_PARTY_SIGNATURE,
      chat_type: 'sender',
    });
    const changed = ['signature', 'query_id', 'chat_type', 'auth_date'].map((name) => withField(initData, name, `${readField(initData, name)}0`));
    const removed = ['signature', 'query_id', 'chat_type', 'auth_date'].map((name) => withoutField(initData, name));
    const added = [withField(initData, 'start_param', 'promo')];

    assert.deepEqual(read(initData), passedWith(USER));
    [...changed, ...removed, ...added].forEach((tampered) => assert.equal(readFailedCheck(tampered), 'signature', tampered));
  });

  test('reads a value as URLSearchParams does: a space of a signed name passes written as "+" and as %20', () => {
    const user = { ...USER, first_name: 'Anna Maria' };
    const withPlus = signInitData({ user });
    const withPercent = withPlus.replaceAll('+', '%20');

    assert.equal(withPlus.includes('Anna+Maria'), true);
    assert.equal(withPercent.includes('Anna%20Maria'), true);
    assert.deepEqual([read(withPlus), read(withPercent)], [passedWith(user), passedWith(user)]);
  });
});

describe('readInitData: the form', () => {
  test('refuses as "form", and never throws for, a value that is no text or an empty one', () => {
    const values = [42, { initData: signInitData({ user: USER }) }, null, undefined, '', [signInitData({ user: USER })], true];

    values.forEach((value) => assert.deepEqual(read(value), refusedAs('form'), String(value)));
  });

  test('refuses as "form" signed initData longer than the schema takes, and takes it at that length', () => {
    const base = signInitData({ user: USER, start_param: '' });
    const fill = SCHEMA_LIMITS.initDataMaxLength - base.length;
    const [atLimit, beyond] = [fill, fill + 1].map((length) => signInitData({ user: USER, start_param: FILLER.repeat(length) }));

    assert.deepEqual([atLimit.length, beyond.length], [SCHEMA_LIMITS.initDataMaxLength, SCHEMA_LIMITS.initDataMaxLength + 1]);
    assert.deepEqual(read(atLimit), passedWith(USER));
    assert.deepEqual(read(beyond), refusedAs('form'));
  });

  test('refuses as "form" a field given twice, the same value twice included: the user, the hash, auth_date', () => {
    const initData = signInitData({ user: USER });
    const repeated = [
      withFieldAgain(initData, 'user'),
      withFieldAgain(initData, 'user', JSON.stringify({ ...USER, id: OTHER_USER_ID })),
      withFieldAgain(initData, 'hash'),
      withFieldAgain(initData, 'auth_date'),
    ];

    repeated.forEach((value) => assert.deepEqual(read(value), refusedAs('form'), value));
  });
});

describe('readInitData: the signature', () => {
  test('refuses as "signature" initData of the Mini App of another bot', () => {
    assert.deepEqual(read(signInitData({ user: USER }, OTHER_BOT_TOKEN)), refusedAs('signature'));
    assert.deepEqual(read(SAMPLE.initData, { maxAge: readSampleMaxAge() }), refusedAs('signature'));
  });

  test('refuses as "signature" a value changed after signing: another id, another name', () => {
    const initData = signInitData({ user: USER });
    const users = [{ ...USER, id: OTHER_USER_ID }, { ...USER, first_name: 'Hanna' }];

    users.forEach((user) => assert.deepEqual(read(withField(initData, 'user', JSON.stringify(user))), refusedAs('signature'), user.first_name));
  });

  test('refuses as "signature" initData without a hash, with one in upper case, one of another length, and a text that holds no fields', () => {
    const initData = signInitData({ user: USER });
    const hash = readField(initData, 'hash');
    const values = [
      withoutField(initData, 'hash'),
      withField(initData, 'hash', hash.toUpperCase()),
      withField(initData, 'hash', hash.slice(0, -2)),
      withField(initData, 'hash', `${hash}00`),
      withField(initData, 'hash', ''),
      'garbage',
    ];

    assert.notEqual(hash, hash.toUpperCase());
    values.forEach((value) => assert.deepEqual(read(value), refusedAs('signature'), value));
  });
});

describe('readInitData: auth_date', () => {
  test('refuses as "auth-date" an auth_date older than maxAge, and takes one within it', () => {
    const now = nowSeconds();

    assert.deepEqual(read(signAt(now - MAX_AGE_SECONDS - MARGIN_SECONDS)), refusedAs('auth-date'));
    assert.deepEqual(read(signAt(now - MAX_AGE_SECONDS + MARGIN_SECONDS)), passedWith(USER));
  });

  test('takes an auth_date ahead of this clock within clockSkew, and refuses as "auth-date" one ahead beyond it', () => {
    const ahead = signAt(nowSeconds() + CLOCK_SKEW_SECONDS + MARGIN_SECONDS);

    assert.deepEqual(read(ahead), refusedAs('auth-date'));
    assert.deepEqual(read(ahead, { clockSkew: WIDER_CLOCK_SKEW }), passedWith(USER));
  });

  test('refuses as "auth-date" a signed initData without an auth_date, or with one that is no number of seconds', () => {
    const now = nowSeconds();
    const values = [
      signInitData({ user: USER, auth_date: null }),
      ...['', 'now', `${now}s`, ` ${now}`, '1e9', 'Infinity', nowUtc().toISOString()].map((authDate) => signAt(authDate)),
    ];

    values.forEach((value) => assert.deepEqual(read(value), refusedAs('auth-date'), value));
  });
});

describe('readInitData: the user', () => {
  test('refuses as "user" a signed payload without a user, such as the contact a Mini App asks for', () => {
    const values = [signInitData({ contact: JSON.stringify(CONTACT) }), signInitData({ query_id: QUERY_ID })];

    values.forEach((value) => assert.deepEqual(read(value), refusedAs('user'), value));
  });

  test('refuses as "user" a user that is no JSON object: no JSON at all, a JSON array, a text, null', () => {
    const values = [signRawUser(NOT_JSON), signInitData({ user: [USER] }), signInitData({ user: NOT_JSON }), signInitData({ user: null })];

    assert.equal(readField(values[0], 'user'), NOT_JSON);
    values.forEach((value) => assert.deepEqual(read(value), refusedAs('user'), value));
  });

  test('refuses as "user" a user whose id is no positive safe integer, and takes the largest safe one', () => {
    const { id, ...withoutId } = USER;
    const users = [
      withoutId,
      { ...USER, id: 0 },
      { ...USER, id: -id },
      { ...USER, id: 1.5 },
      { ...USER, id: String(id) },
      { ...USER, id: 2 ** 53 },
      { ...USER, id: null },
    ];
    const largest = { ...USER, id: Number.MAX_SAFE_INTEGER };

    users.forEach((user) => assert.deepEqual(read(signInitData({ user })), refusedAs('user'), JSON.stringify(user.id)));
    assert.deepEqual(read(signInitData({ user: largest })), passedWith(largest));
  });
});

describe('readInitData: the order of the checks', () => {
  test('names the first check that fails: a field given twice before the signature, the signature before auth_date, auth_date before the user', () => {
    const stale = nowSeconds() - MAX_AGE_SECONDS - MARGIN_SECONDS;
    const forged = signInitData({ user: USER, auth_date: String(stale) }, OTHER_BOT_TOKEN);

    assert.deepEqual([
      readFailedCheck(withFieldAgain(forged, 'user')),
      readFailedCheck(forged),
      readFailedCheck(signAt(stale, {})),
    ], ['form', 'signature', 'auth-date']);
  });
});

describe('readInitData: the options', () => {
  test('throws a TypeError without the token of the bot, or without maxAge and clockSkew durations above zero, whatever the initData', () => {
    const wrong = [
      { botToken: undefined },
      { botToken: '' },
      { botToken: 42 },
      { maxAge: undefined },
      { maxAge: '0s' },
      { maxAge: '-1h' },
      { maxAge: '1 hour' },
      { maxAge: MAX_AGE_SECONDS },
      { clockSkew: undefined },
      { clockSkew: '0s' },
      { clockSkew: '-1m' },
      { clockSkew: CLOCK_SKEW_SECONDS },
    ];
    const initData = signInitData({ user: USER });

    wrong.forEach((options) => {
      [initData, 42].forEach((value) => assert.throws(() => read(value, options), typeErrorOf(SIGNATURE_MESSAGE), JSON.stringify(options)));
    });
    assert.throws(() => readInitData(initData), typeErrorOf(SIGNATURE_MESSAGE));
  });
});
