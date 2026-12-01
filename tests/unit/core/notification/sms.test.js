import { composeSms, SMS_MAX_LENGTH } from '#core/notification/sms.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const NAME = 'Node Fastify Starter';
const SHORT_NAME = 'Acme';
const MIN_NAME_LENGTH = 8;
const ELLIPSIS = '…';
const EMOJI = '😀';

// One segment of UCS-2, which a single letter outside GSM-7 brings in for the whole text.
const ONE_SEGMENT_LENGTH = 70;

const ARGUMENTS_MESSAGE = 'composeSms(variants, part, { minPartLength }) requires a non-empty list of functions of the part and the part, a string';
const MIN_LENGTH_MESSAGE = 'composeSms(variants, part, { minPartLength }) requires minPartLength to be a non-negative integer';
const OVERFLOW_MESSAGE = `composeSms(variants, part): the barest text is longer than ${ONE_SEGMENT_LENGTH} characters without the part`;

// A text of its own words, so many characters of them, and then the part.
function filler(length, character = 'x') {
  return character.repeat(length);
}

function composeName(name) {
  return name;
}

describe('SMS_MAX_LENGTH', () => {
  test('is 70 UTF-16 units: one segment of UCS-2, one bill in any language', () => {
    assert.equal(SMS_MAX_LENGTH, ONE_SEGMENT_LENGTH);
  });
});

describe('composeSms(): the variant', () => {
  test('takes the first variant whose own words leave the part whole', () => {
    const text = composeSms([(name) => `048213 is your ${name} code.`, (name) => name], NAME);

    assert.equal(text, `048213 is your ${NAME} code.`);
  });

  test('takes the first variant that leaves the part at least minPartLength, and cuts the part to its room with an ellipsis', () => {
    const text = composeSms([(name) => `${filler(60)}${name}`, (name) => name], NAME, { minPartLength: MIN_NAME_LENGTH });

    assert.equal(text, `${filler(60)}Node Fast${ELLIPSIS}`);
    assert.equal(text.length, SMS_MAX_LENGTH);
  });

  test('goes to the next variant when the first would cut the part below minPartLength', () => {
    const variants = [(name) => `${filler(63)}${name}`, (name) => `${filler(10, 'y')}${name}`];

    assert.equal(composeSms(variants, NAME, { minPartLength: MIN_NAME_LENGTH }), `${filler(10, 'y')}${NAME}`);
    assert.equal(composeSms(variants, NAME, { minPartLength: 7 }), `${filler(63)}Node F${ELLIPSIS}`);
  });

  test('asks of a part shorter than minPartLength only its own length', () => {
    const variants = [(name) => `${filler(66)}${name}`, (name) => name];

    assert.equal(composeSms(variants, SHORT_NAME, { minPartLength: MIN_NAME_LENGTH }), `${filler(66)}${SHORT_NAME}`);
  });

  test('takes a variant of exactly 70 units with the part whole, and cuts nothing of it', () => {
    const text = composeSms([(name) => `${filler(SMS_MAX_LENGTH - NAME.length)}${name}`], NAME, { minPartLength: MIN_NAME_LENGTH });

    assert.equal(text, `${filler(SMS_MAX_LENGTH - NAME.length)}${NAME}`);
  });

  test('takes the last variant in any case, the part cut to the room it leaves, to nothing when it leaves none', () => {
    assert.equal(composeSms([(name) => `${filler(68)}${name}`], NAME, { minPartLength: MIN_NAME_LENGTH }), `${filler(68)}N${ELLIPSIS}`);
    assert.equal(composeSms([(name) => `${filler(70)}${name}`], NAME, { minPartLength: MIN_NAME_LENGTH }), filler(70));
  });

  test('takes no minimum by default: the first variant with any room is cut to it', () => {
    assert.equal(composeSms([(name) => `${filler(68)}${name}`, (name) => name], NAME), `${filler(68)}N${ELLIPSIS}`);
  });

  test('skips a variant that is longer than 70 units without the part', () => {
    assert.equal(composeSms([(name) => `${filler(80)}${name}`, (name) => `y${name}`], NAME), `y${NAME}`);
  });
});

describe('composeSms(): the length', () => {
  test('counts UTF-16 units: a Cyrillic letter is one, an emoji two', () => {
    const cyrillic = composeSms([(name) => `${filler(60, 'ї')}${name}`], NAME);
    const emoji = composeSms([(name) => `${filler(30, EMOJI)}${name}`], NAME);

    assert.equal(cyrillic, `${filler(60, 'ї')}Node Fast${ELLIPSIS}`);
    assert.equal(emoji, `${filler(30, EMOJI)}Node Fast${ELLIPSIS}`);
    assert.equal(emoji.length, SMS_MAX_LENGTH);
  });

  test('never cuts the part inside a character of two units', () => {
    const text = composeSms([(name) => `${filler(65)}${name}`], filler(10, EMOJI));

    assert.equal(text, `${filler(65)}${EMOJI}${EMOJI}${ELLIPSIS}`);
    assert.equal(text.isWellFormed(), true);
  });

  test('keeps every text at most 70 units and the part whole whenever it fits, for any length of the words and the part', () => {
    Array.from({ length: SMS_MAX_LENGTH + 1 }, (unused, wordsLength) => wordsLength).forEach((wordsLength) => {
      Array.from({ length: 101 }, (unused, partLength) => filler(partLength, 'p')).forEach((part) => {
        const text = composeSms([(name) => `${filler(wordsLength)}${name}`], part);
        const label = `${wordsLength} + ${part.length}`;

        assert.ok(text.length <= SMS_MAX_LENGTH, label);
        assert.equal(text === `${filler(wordsLength)}${part}`, wordsLength + part.length <= SMS_MAX_LENGTH, label);
      });
    });
  });

  test('refuses a barest variant that is longer than 70 units without the part', () => {
    [[(name) => `${filler(71)}${name}`], [(name) => `${filler(75)}${name}`, (name) => `${filler(71)}${name}`]].forEach((variants) => {
      assert.throws(() => composeSms(variants, NAME), { name: 'TypeError', message: OVERFLOW_MESSAGE });
    });
  });
});

describe('composeSms(): arguments', () => {
  test('requires a non-empty list of functions of the part and the part, a string', () => {
    const calls = [
      [],
      [composeName, NAME],
      [[], NAME],
      [[composeName, 'text'], NAME],
      [[composeName], null],
      [[composeName], 42],
      [[composeName]],
    ];

    calls.forEach((args, index) => {
      assert.throws(() => composeSms(...args), { name: 'TypeError', message: ARGUMENTS_MESSAGE }, String(index));
    });
  });

  test('requires minPartLength to be a non-negative integer', () => {
    [-1, 1.5, '8', Number.NaN, null].forEach((minPartLength) => {
      assert.throws(() => composeSms([composeName], NAME, { minPartLength }), { name: 'TypeError', message: MIN_LENGTH_MESSAGE }, String(minPartLength));
    });
  });
});
