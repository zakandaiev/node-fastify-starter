import { toStorageKey } from '#core/storage/key.js';
import { UUID_LENGTH } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// No text: a store that decoded the bytes on the way would give back others.
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2D, 0x00, 0xFF, 0xFE, 0x80, 0xC3, 0x28, 0x0A]);
const OTHER_BYTES = Buffer.from('%PDF-2.0\n');

const KEY_COUNT = 5;
const PAGE_LIMIT = 2;

// A code of the store, never the key: EEXIST on a disk, PreconditionFailed in S3.
const WRITE_FAILURE_REGEXP = /^Storage failed to write a file: [A-Za-z\d.]+$/;
const LIST_REFUSAL = 'storage.list({ after, limit, signal }) requires limit to be a positive integer, and after null or a key made by toStorageKey(extension)';

const UUID = '019a0000-0000-7000-8000-000000000000';
const BAD_KEYS = Object.freeze([
  '../x.png',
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
  {},
  [`${UUID}.png`],
]);

async function putKeys(storage, count) {
  const keys = Array.from({ length: count }, (unused, index) => toStorageKey(index % 2 ? 'png' : 'webp'));

  await Promise.all(keys.map((key) => storage.put(key, BYTES)));

  return keys.toSorted();
}

// Names a store may hold beside its keys, some of them between two keys: another type of a key, the upper-case twin of a
// key that is never put (a disk blind to case would write over the key itself), a dot file, a folder, a note.
function toForeignNames(keys) {
  const twin = toStorageKey('png');

  return [
    `${keys[1].slice(0, UUID_LENGTH)}.exe`,
    `${twin.slice(0, UUID_LENGTH).toUpperCase()}${twin.slice(UUID_LENGTH)}`,
    `.${keys[2]}`,
    `folder/${keys[0]}`,
    'notes.txt',
  ];
}

async function walk(storage, cursor = null, pages = []) {
  const page = await storage.list({ after: cursor, limit: PAGE_LIMIT });

  return page.length
    ? walk(storage, page.at(-1), [...pages, page])
    : pages;
}

async function readsWhatItPuts({ storage }) {
  const key = toStorageKey('pdf');

  assert.equal(await storage.get(key), null);
  assert.equal(await storage.put(key, BYTES), undefined);

  const bytes = await storage.get(key);

  assert.ok(Buffer.isBuffer(bytes));
  assert.deepEqual(bytes, BYTES);
  assert.equal(await storage.get(toStorageKey('pdf')), null);
}

async function neverWritesOver({ storage }) {
  const key = toStorageKey('jpg');

  await storage.put(key, BYTES);

  await assert.rejects(storage.put(key, OTHER_BYTES), (error) => {
    assert.match(error.message, WRITE_FAILURE_REGEXP);
    assert.equal(error.message.includes(key), false);

    return true;
  });
  assert.deepEqual(await storage.get(key), BYTES);
}

async function findsAndDeletes({ storage }) {
  const key = toStorageKey('webp');

  assert.equal(await storage.exists(key), false);

  await storage.put(key, BYTES);

  assert.equal(await storage.exists(key), true);
  assert.equal(await storage.exists(toStorageKey('webp')), false);
  assert.equal(await storage.delete(key), true);
  assert.equal(await storage.exists(key), false);
  assert.equal(await storage.get(key), null);
}

async function listsTheKeys({ storage, placeForeign }) {
  const keys = await putKeys(storage, KEY_COUNT);

  await Promise.all(toForeignNames(keys).map((name) => placeForeign(name)));

  const pages = await walk(storage);

  assert.deepEqual(await storage.list({ limit: KEY_COUNT * 2 }), keys);
  assert.deepEqual(pages, [keys.slice(0, 2), keys.slice(2, 4), keys.slice(4)]);
  assert.deepEqual(await storage.list({ after: keys[0], limit: 1 }), [keys[1]]);
  assert.deepEqual(await storage.list({ after: keys.at(-1), limit: PAGE_LIMIT }), []);
}

function givesTheAddress({ storage }) {
  const key = toStorageKey('png');
  const address = storage.url(key);

  assert.equal(new URL(address).pathname.split('/').at(-1), key);
  assert.equal(storage.url(key), address);
}

async function refusesForeignKeys({ storage }) {
  const methods = [
    [(key) => storage.put(key, BYTES), 'storage.put(key, bytes)'],
    [(key) => storage.get(key), 'storage.get(key)'],
    [(key) => storage.delete(key), 'storage.delete(key)'],
    [(key) => storage.exists(key), 'storage.exists(key)'],
  ];

  await Promise.all([
    ...BAD_KEYS.flatMap((key) => methods.map(([call, signature]) => assert.rejects(call(key), {
      name: 'TypeError',
      message: `${signature} requires a key made by toStorageKey(extension)`,
    }))),
    ...[0, 1.5, null].map((limit) => assert.rejects(storage.list({ limit }), { name: 'TypeError', message: LIST_REFUSAL })),
    assert.rejects(storage.list({ after: BAD_KEYS[0], limit: 1 }), { name: 'TypeError', message: LIST_REFUSAL }),
  ]);
  BAD_KEYS.forEach((key) => assert.throws(() => storage.url(key), {
    name: 'TypeError',
    message: 'storage.url(key) requires a key made by toStorageKey(extension)',
  }));
  assert.deepEqual(await storage.list({ limit: KEY_COUNT }), []);
}

const CONTRACT = Object.freeze([
  ['puts a file and reads it back byte for byte, and reads null for a key that holds none', readsWhatItPuts],
  ['never writes over a key: a second put fails with the work and a code alone, and the first file stays', neverWritesOver],
  ['finds a file once it is put, deletes it, and finds it no more', findsAndDeletes],
  ['lists its keys in ascending order, past after and at most limit of them, and no other name: a walk reads them whole, once', listsTheKeys],
  ['gives an address of a file whose last segment is the key, the same at every call', givesTheAddress],
  ['refuses in every method a key toStorageKey did not make, and a list it cannot page by, and stores nothing', refusesForeignKeys],
]);

// What every driver of core/storage does alike, each test on a store of its own: open(t) gives { storage, placeForeign },
// and placeForeign(name) puts a file of a name outside the key form beside the keys.
export function describeStorageContract(name, { skip = false, open }) {
  describe(name, { skip }, () => {
    CONTRACT.forEach(([title, check]) => test(title, async (t) => check(await open(t))));
  });
}
