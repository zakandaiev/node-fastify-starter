import { CAPTCHA_ACTION } from '#enums/captcha-action.js';
import { CAPTCHA_REFUSAL } from '#enums/captcha-refusal.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// What Google takes for an action, in the case the catalog writes it in.
const ACTION_REGEXP = /^[a-z0-9_/]+$/;

describe('CAPTCHA_ACTION', () => {
  test('names each action once, in lower case of the alphabet Google takes, and is frozen', () => {
    const actions = Object.values(CAPTCHA_ACTION);

    assert.ok(Object.isFrozen(CAPTCHA_ACTION));
    assert.equal(new Set(actions).size, actions.length);
    actions.forEach((action) => assert.match(action, ACTION_REGEXP));
    assert.equal(CAPTCHA_ACTION.PHONE_CODE, 'phone_code');
  });
});

describe('CAPTCHA_REFUSAL', () => {
  test('names each reason once in kebab case, and is frozen', () => {
    const reasons = Object.values(CAPTCHA_REFUSAL);

    assert.ok(Object.isFrozen(CAPTCHA_REFUSAL));
    assert.equal(new Set(reasons).size, reasons.length);
    Object.entries(CAPTCHA_REFUSAL).forEach(([name, reason]) => assert.equal(reason, name.toLowerCase().replaceAll('_', '-')));
  });
});
