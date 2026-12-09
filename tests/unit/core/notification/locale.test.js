import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  formatDateTime,
  formatMinutes,
  resolveLocale,
  resolveTimeZone,
} from '#core/notification/locale.js';
import { LOCALE } from '#enums/locale.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { UNKNOWN_LOCALE, UNKNOWN_REGIONAL_LOCALE } from '#root/tests/helper/notification.js';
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
      assert.equal(resolveLocale(null, UNKNOWN_LOCALE, LOCALE.UK, LOCALE.EN), LOCALE.UK);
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
      assert.equal(resolveLocale(UNKNOWN_REGIONAL_LOCALE, 'ukr', 'english', '', 42, {}, null, undefined), LOCALE.EN);
    });
    run(() => assert.equal(resolveLocale(UNKNOWN_REGIONAL_LOCALE), LOCALE.UK), createTestConfig({ notification: { defaultLocale: LOCALE.UK } }));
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

describe('formatMinutes()', () => {
  test('writes the minutes in English, one minute and more', () => {
    run(() => {
      assert.equal(formatMinutes(1, { locale: LOCALE.EN }), '1 minute');
      assert.equal(formatMinutes(10, { locale: LOCALE.EN }), '10 minutes');
      assert.equal(formatMinutes(1.5, { locale: LOCALE.EN }), '1.5 minutes');
      assert.equal(formatMinutes(0, { locale: LOCALE.EN }), '0 minutes');
    });
  });

  test('writes the minutes in Ukrainian in each of its plural forms, as the engine knows them', () => {
    const forms = [
      [1, '1 хвилина'],
      [21, '21 хвилина'],
      [2, '2 хвилини'],
      [22, '22 хвилини'],
      [5, '5 хвилин'],
      [10, '10 хвилин'],
      [11, '11 хвилин'],
      [1.5, '1,5 хвилини'],
    ];

    run(() => {
      forms.forEach(([minutes, text]) => assert.equal(formatMinutes(minutes, { locale: LOCALE.UK }), text, text));
    });
  });

  test('reads the language of a tag, and takes the default locale of the config for one the templates are not written in', () => {
    run(() => {
      assert.equal(formatMinutes(10, { locale: 'uk-UA' }), '10 хвилин');
      assert.equal(formatMinutes(10, { locale: UNKNOWN_REGIONAL_LOCALE }), '10 minutes');
      assert.equal(formatMinutes(10), '10 minutes');
    });
    run(() => assert.equal(formatMinutes(10, { locale: UNKNOWN_REGIONAL_LOCALE }), '10 хвилин'), createTestConfig({ notification: { defaultLocale: LOCALE.UK } }));
  });

  test('gives null for what is no number of minutes: a text, a number that is not finite and one below zero', () => {
    run(() => {
      ['10', '', null, undefined, {}, [10], true, Number.NaN, Infinity, -Infinity, -1, -0.5].forEach((minutes) => {
        assert.equal(formatMinutes(minutes, { locale: LOCALE.EN }), null, String(minutes));
      });
    });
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
      assert.equal(formatDateTime(MOMENT, { locale: UNKNOWN_LOCALE, timeZone: 'Mars/Olympus_Mons' }), formatDateTime(MOMENT, { locale: LOCALE.EN, timeZone: 'UTC' }));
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
