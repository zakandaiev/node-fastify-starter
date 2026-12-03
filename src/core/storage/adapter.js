import { isStorageKey } from '#core/storage/key.js';
import { assertSignal } from '#utils/async.js';
import { isNonEmptyString, isPositiveInteger } from '#utils/type.js';
import { isUint8Array } from 'node:util/types';

export const STORAGE_OPERATION = Object.freeze({
  WRITE: 'write a file',
  READ: 'read a file',
  DELETE: 'delete a file',
  CHECK: 'check a file',
  LIST: 'list the files',
});

export const STORAGE_SIGNATURE = Object.freeze({
  PUT: 'storage.put(key, bytes)',
  GET: 'storage.get(key)',
  DELETE: 'storage.delete(key)',
  EXISTS: 'storage.exists(key)',
  LIST: 'storage.list({ after, limit, signal })',
  URL: 'storage.url(key)',
});

const OPERATIONS = Object.freeze(Object.values(STORAGE_OPERATION));

export function assertStorageKey(key, signature) {
  if (!isStorageKey(key)) {
    throw new TypeError(`${signature} requires a key made by toStorageKey(extension)`);
  }

  return true;
}

export function assertStorageBytes(bytes) {
  if (!isUint8Array(bytes)) {
    throw new TypeError(`${STORAGE_SIGNATURE.PUT} requires the bytes of the file as a Buffer or a Uint8Array`);
  }

  return true;
}

export function assertListOptions({ after, limit, signal } = {}) {
  if (!isPositiveInteger(limit) || (after !== null && !isStorageKey(after))) {
    throw new TypeError(`${STORAGE_SIGNATURE.LIST} requires limit to be a positive integer, and after null or a key made by toStorageKey(extension)`);
  }

  assertSignal(signal, STORAGE_SIGNATURE.LIST);

  return true;
}

// The work and a code only: a key, a path or an address in the text would make an alert told by its message never
// repeat.
export function toStorageError(operation, reason, cause) {
  if (!OPERATIONS.includes(operation) || !isNonEmptyString(reason)) {
    throw new TypeError('toStorageError(operation, reason, cause) requires an operation of STORAGE_OPERATION and a reason, such as the code of the failure');
  }

  return new Error(`Storage failed to ${operation}: ${reason}`, { cause });
}
