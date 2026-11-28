import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { formatDateTime, resolveLocale, resolveTimeZone } from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const MOMENT = '2026-11-28T10:15:00.000Z';
const KYIV = 'Europe/Kyiv';

function run(fn, config = createTestConfig()) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

describe('resolveLocale()', () => {
  test('gives the first candidate whose language the templates are written in', () => {
    run(() => {
      assert.equal(resolveLocale(LOCALE.UK), LOCALE.UK);
      assert.equal(resolveLocale(LOCALE.EN, LOCALE.UK), LOCALE.EN);
      assert.equal(resolveLocale(null, 'de', LOCALE.UK, LOCALE.EN), LOCALE.UK);
    });
  });

  test('reads the language of a tag, in any case and with either separator', () => {
    run(() => {
      ['uk-UA', 'uk_UA', 'UK', 'Uk-Cyrl-UA', ' uk '].forEach((tag) => assert.equal(resolveLocale(tag), LOCALE.UK, tag));
      assert.equal(resolveLocale('en-GB'), LOCALE.EN);
    });
  });

  test('gives the default locale of the config when no candidate fits', () => {
    run(() => {
      assert.equal(resolveLocale(), LOCALE.EN);
      assert.equal(resolveLocale('de-DE', 'ukr', 'english', '', 42, {}, null, undefined), LOCALE.EN);
    });
    run(() => assert.equal(resolveLocale('de-DE'), LOCALE.UK), createTestConfig({ notification: { defaultLocale: LOCALE.UK } }));
  });
});

describe('resolveTimeZone()', () => {
  test('keeps a zone the engine knows as it is written', () => {
    [KYIV, 'Europe/Kiev', 'UTC', 'America/New_York'].forEach((zone) => assert.equal(resolveTimeZone(zone), zone));
  });

  test('gives UTC for anything else', () => {
    ['Mars/Olympus_Mons', '', 'x'.repeat(65), null, undefined, 42].forEach((zone) => assert.equal(resolveTimeZone(zone), 'UTC', String(zone)));
  });
});

describe('formatDateTime()', () => {
  test('writes the moment in the zone of the recipient and names the zone', () => {
    run(() => {
      const kyiv = formatDateTime(MOMENT, { locale: LOCALE.UK, timeZone: KYIV });
      const utc = formatDateTime(MOMENT, { locale: LOCALE.UK, timeZone: 'UTC' });

      assert.match(kyiv, /12:15/);
      assert.match(kyiv, /GMT\+2/);
      assert.match(utc, /10:15/);
      assert.match(utc, /UTC/);
    });
  });

  test('writes the moment in the language of the recipient', () => {
    run(() => {
      const english = formatDateTime(MOMENT, { locale: LOCALE.EN, timeZone: 'America/New_York' });
      const ukrainian = formatDateTime(MOMENT, { locale: LOCALE.UK, timeZone: KYIV });

      assert.match(english, /November 28, 2026/);
      assert.match(english, /5:15/);
      assert.match(ukrainian, /28 листопада 2026/);
    });
  });

  test('takes a Date and a timestamp as well as an ISO string', () => {
    run(() => {
      const expected = formatDateTime(MOMENT, { locale: LOCALE.EN, timeZone: KYIV });

      assert.equal(formatDateTime(new Date(MOMENT), { locale: LOCALE.EN, timeZone: KYIV }), expected);
      assert.equal(formatDateTime(Date.parse(MOMENT), { locale: LOCALE.EN, timeZone: KYIV }), expected);
    });
  });

  test('falls back to UTC and to the default locale for what it cannot read', () => {
    run(() => {
      assert.equal(formatDateTime(MOMENT, { locale: 'de', timeZone: 'Mars/Olympus_Mons' }), formatDateTime(MOMENT, { locale: LOCALE.EN, timeZone: 'UTC' }));
      assert.equal(formatDateTime(MOMENT), formatDateTime(MOMENT, { locale: LOCALE.EN, timeZone: 'UTC' }));
    });
  });

  test('gives null for a moment it cannot read, a local time without its zone included', () => {
    run(() => {
      ['yesterday', '2026-11-28T10:15:00', '', null, undefined, {}, Number.NaN].forEach((value) => {
        assert.equal(formatDateTime(value, { locale: LOCALE.EN, timeZone: KYIV }), null, String(value));
      });
    });
  });
});
