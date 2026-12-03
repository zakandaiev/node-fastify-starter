import {
  assertListOptions,
  assertStorageBytes,
  assertStorageKey,
  STORAGE_OPERATION,
  STORAGE_SIGNATURE,
  toStorageError,
} from '#core/storage/adapter.js';
import { toStorageKey } from '#core/storage/key.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const UUID = '019a0000-0000-7000-8000-000000000000';

const BAD_KEYS = Object.freeze([
  `../${UUID}.png`,
  `a/${UUID}.png`,
  `${UUID.toUpperCase()}.png`,
  `${UUID}.exe`,
  `${UUID}.PNG`,
  UUID,
  '',
  null,
  undefined,
  1,
  [`${UUID}.png`],
  Buffer.from(`${UUID}.png`),
]);

const LIST_REFUSAL = 'storage.list({ after, limit, signal }) requires limit to be a positive integer, and after null or a key made by toStorageKey(extension)';
const SIGNAL_REFUSAL = 'storage.list({ after, limit, signal }) requires signal to be an AbortSignal';

describe('STORAGE_OPERATION and STORAGE_SIGNATURE', () => {
  test('name the work a failure of any driver tells of, and the methods every driver gives', () => {
    assert.deepEqual(STORAGE_OPERATION, {
      WRITE: 'write a file',
      READ: 'read a file',
      DELETE: 'delete a file',
      CHECK: 'check a file',
      LIST: 'list the files',
    });
    assert.deepEqual(STORAGE_SIGNATURE, {
      PUT: 'storage.put(key, bytes)',
      GET: 'storage.get(key)',
      DELETE: 'storage.delete(key)',
      EXISTS: 'storage.exists(key)',
      LIST: 'storage.list({ after, limit, signal })',
      URL: 'storage.url(key)',
    });
    assert.ok(Object.isFrozen(STORAGE_OPERATION));
    assert.ok(Object.isFrozen(STORAGE_SIGNATURE));
  });
});

describe('assertStorageKey', () => {
  test('passes a key made by toStorageKey, of every extension', () => {
    ['jpg', 'png', 'webp', 'gif', 'pdf'].forEach((extension) => {
      assert.equal(assertStorageKey(toStorageKey(extension), STORAGE_SIGNATURE.GET), true);
    });
  });

  test('refuses any other value with the signature of the method it was given', () => {
    BAD_KEYS.forEach((key) => {
      assert.throws(() => assertStorageKey(key, STORAGE_SIGNATURE.EXISTS), {
        name: 'TypeError',
        message: 'storage.exists(key) requires a key made by toStorageKey(extension)',
      });
    });
  });
});

describe('assertStorageBytes', () => {
  test('passes a Buffer and a Uint8Array, a view among them', () => {
    [Buffer.from('bytes'), Uint8Array.from([1, 2]), Buffer.from('padded').subarray(1, 3)].forEach((bytes) => {
      assert.equal(assertStorageBytes(bytes), true);
    });
  });

  test('refuses anything else', () => {
    ['text', null, undefined, 1, [1, 2], new ArrayBuffer(2), new DataView(new ArrayBuffer(2)), new Uint16Array(2), new Uint8ClampedArray(2)].forEach((bytes) => {
      assert.throws(() => assertStorageBytes(bytes), {
        name: 'TypeError',
        message: 'storage.put(key, bytes) requires the bytes of the file as a Buffer or a Uint8Array',
      });
    });
  });
});

describe('assertListOptions', () => {
  test('passes a positive limit with after null or a key, and with or without an AbortSignal, an aborted one too', () => {
    assert.equal(assertListOptions({ after: null, limit: 1 }), true);
    assert.equal(assertListOptions({ after: toStorageKey('png'), limit: 1000 }), true);
    assert.equal(assertListOptions({ after: null, limit: 1, signal: new AbortController().signal }), true);
    assert.equal(assertListOptions({ after: null, limit: 1, signal: AbortSignal.abort() }), true);
  });

  test('refuses a signal that is not an AbortSignal', () => {
    [null, {}, { aborted: true }, 'signal', new AbortController()].forEach((signal) => {
      assert.throws(() => assertListOptions({ after: null, limit: 1, signal }), { name: 'TypeError', message: SIGNAL_REFUSAL });
    });
  });

  test('refuses a limit that is not a positive integer and an after that is not a key, a missing one included', () => {
    const limits = [undefined, null, 0, -1, 1.5, '3', Number.NaN, Infinity];
    const cursors = [undefined, '', 'x', UUID, `${UUID}.exe`, `${UUID.toUpperCase()}.png`, 1, {}, [toStorageKey('png')]];

    limits.forEach((limit) => {
      assert.throws(() => assertListOptions({ after: null, limit }), { name: 'TypeError', message: LIST_REFUSAL });
    });
    cursors.forEach((after) => {
      assert.throws(() => assertListOptions({ after, limit: 1 }), { name: 'TypeError', message: LIST_REFUSAL });
    });
    assert.throws(() => assertListOptions(), { name: 'TypeError', message: LIST_REFUSAL });
  });
});

describe('toStorageError', () => {
  test('is a plain Error of the work and the reason alone, with its cause kept', () => {
    const cause = Object.assign(new Error(`EIO: i/o error, open '/srv/upload/${UUID}.png'`), { code: 'EIO' });
    const error = toStorageError(STORAGE_OPERATION.READ, 'EIO', cause);

    assert.equal(error.constructor, Error);
    assert.equal(error.message, 'Storage failed to read a file: EIO');
    assert.equal(error.cause, cause);
    assert.equal(Object.hasOwn(error, 'statusCode'), false);
    assert.equal(toStorageError(STORAGE_OPERATION.LIST, 'NoSuchBucket').message, 'Storage failed to list the files: NoSuchBucket');
  });

  test('refuses an operation no driver names and a reason that is not text', () => {
    const message = 'toStorageError(operation, reason, cause) requires an operation of STORAGE_OPERATION and a reason, such as the code of the failure';

    [undefined, '', 'WRITE', 'write', 'write a file ', 1].forEach((operation) => {
      assert.throws(() => toStorageError(operation, 'EIO'), { name: 'TypeError', message });
    });
    [undefined, null, '', 5, {}].forEach((reason) => {
      assert.throws(() => toStorageError(STORAGE_OPERATION.WRITE, reason), { name: 'TypeError', message });
    });
  });
});
