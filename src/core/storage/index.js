import { getContext } from '#core/context/index.js';
import { createLocalStorage } from '#core/storage/local.js';
import { createS3Storage } from '#core/storage/s3.js';
import { STORAGE_DRIVER } from '#enums/storage-driver.js';
import { isObject, isString } from '#utils/type.js';
import { inspect } from 'node:util';

// A driver makes the adapter { put, get, delete, exists, list, url } of the storage section and the base URL of the app:
// another backend is one more entry here. The storage cleanup walks list({ after, limit, signal }): the keys past "after"
// in ascending order, at most "limit", as S3 lists with StartAfter and MaxKeys; once the signal aborts, it throws its reason.
const STORAGE_DRIVERS = Object.freeze({
  [STORAGE_DRIVER.LOCAL]: createLocalStorage,
  [STORAGE_DRIVER.S3]: createS3Storage,
});

export function createStorage(storageConfig, { baseUrl } = {}) {
  if (!isObject(storageConfig)) {
    throw new TypeError('createStorage(storageConfig, { baseUrl }) requires the storage section of config.upload');
  }

  const { driver } = storageConfig;

  if (!isString(driver) || !Object.hasOwn(STORAGE_DRIVERS, driver)) {
    throw new TypeError(`config.upload.storage requires a driver of ${Object.keys(STORAGE_DRIVERS).join(', ')}: received ${inspect(driver)}`);
  }

  return STORAGE_DRIVERS[driver]({ ...storageConfig, baseUrl });
}

export function getStorage() {
  const { storage } = getContext();

  if (!storage) {
    throw new Error('The context has no storage: build it with createContext({ config, log, storage })');
  }

  return storage;
}
