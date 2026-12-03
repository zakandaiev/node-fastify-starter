import {
  assertListOptions,
  assertStorageBytes,
  assertStorageKey,
  STORAGE_OPERATION,
  STORAGE_SIGNATURE,
  toStorageError,
} from '#core/storage/adapter.js';
import { isStorageKey } from '#core/storage/key.js';
import { isNonEmptyString, isString } from '#utils/type.js';
import { isBaseUrl } from '#utils/validate.js';
import {
  access,
  mkdir,
  open,
  opendir,
  readFile,
  unlink,
} from 'node:fs/promises';
import nodePath from 'node:path';

// "x": the open fails on a file that is there, so a key is never written over.
const NEW_FILE_FLAG = 'wx';

// A root that is a file holds no file either: Windows answers ENOENT there, the others ENOTDIR.
const MISSING_CODES = Object.freeze(['ENOENT', 'ENOTDIR']);
const UNKNOWN_CODE = 'UNKNOWN';

const FACTORY_SIGNATURE = 'createLocalStorage({ root, publicPath, baseUrl })';

// A listing sorts the names it holds and keeps the smallest once they pass this many times its limit: memory stays
// bounded, and a sort comes once for each limit of names, not for each name.
const LIST_BUFFER_FACTOR = 2;

// Segments of letters, digits, "_" and "-": an address that needs no encoding, and no dot segment to lead out of it.
const PUBLIC_PATH_REGEXP = /^(?:\/[\w-]+)+\/$/;

function assertOptions({ root, publicPath, baseUrl }) {
  if (!isNonEmptyString(root) || !nodePath.isAbsolute(root)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires root to be an absolute path: a relative one would follow the working directory of the process`);
  }

  if (!isString(publicPath) || !PUBLIC_PATH_REGEXP.test(publicPath)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires publicPath to start and end with "/" and to hold segments of letters, digits, "_" and "-", such as "/upload/"`);
  }

  if (!isBaseUrl(baseUrl)) {
    throw new TypeError(`${FACTORY_SIGNATURE} requires baseUrl to pass isBaseUrl(), as config.app.url does`);
  }
}

// The text of an error of fs names the path, and with it the UUID of the file: only its code goes into the message.
function toFileError(operation, error) {
  const code = isNonEmptyString(error?.code)
    ? error.code
    : UNKNOWN_CODE;

  return toStorageError(operation, code, error);
}

function toFilePath(state, key) {
  return nodePath.join(state.root, key);
}

async function createRoot(state) {
  try {
    await mkdir(state.root, { recursive: true });
  } catch (error) {
    state.rootCreation = null;

    throw error;
  }
}

// One creation for all the puts that wait for it; one that failed is tried again by the next put.
function prepareRoot(state) {
  state.rootCreation ??= createRoot(state);

  return state.rootCreation;
}

// A file the disk filled up under would stay, cut short, under a key nobody holds.
async function writeNewFile(filePath, bytes) {
  const handle = await open(filePath, NEW_FILE_FLAG);

  try {
    await handle.writeFile(bytes);
    await handle.close();
  } catch (error) {
    await Promise.allSettled([handle.close(), unlink(filePath)]);

    throw error;
  }
}

async function runOnFile(operation, action, missingResult) {
  try {
    return await action();
  } catch (error) {
    if (MISSING_CODES.includes(error?.code)) {
      return missingResult;
    }

    throw toFileError(operation, error);
  }
}

async function put(state, key, bytes) {
  assertStorageKey(key, STORAGE_SIGNATURE.PUT);
  assertStorageBytes(bytes);

  try {
    await prepareRoot(state);
    await writeNewFile(toFilePath(state, key), bytes);
  } catch (error) {
    throw toFileError(STORAGE_OPERATION.WRITE, error);
  }
}

async function get(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.GET);

  return runOnFile(STORAGE_OPERATION.READ, () => readFile(toFilePath(state, key)), null);
}

async function remove(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.DELETE);

  return runOnFile(STORAGE_OPERATION.DELETE, async () => {
    await unlink(toFilePath(state, key));

    return true;
  }, false);
}

async function exists(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.EXISTS);

  return runOnFile(STORAGE_OPERATION.CHECK, async () => {
    await access(toFilePath(state, key));

    return true;
  }, false);
}

function keepSmallest(names, limit) {
  return names.toSorted().slice(0, limit);
}

function addName(listing, entry) {
  const { name } = entry;

  if (!entry.isFile() || !isStorageKey(name) || (listing.after !== null && name <= listing.after)) {
    return false;
  }

  listing.names.push(name);

  if (listing.names.length > listing.limit * LIST_BUFFER_FACTOR) {
    listing.names = keepSmallest(listing.names, listing.limit);
  }

  return true;
}

// A step settles the promise of the whole listing instead of returning the next step: a recursion that returns its next
// step keeps a promise for every name of the directory until the last one, and the root holds far more than the limit.
async function readEntries(dir, listing) {
  try {
    const entry = await dir.read();

    if (entry === null) {
      listing.settled.resolve(keepSmallest(listing.names, listing.limit));

      return true;
    }

    addName(listing, entry);
    readEntries(dir, listing);
  } catch (error) {
    listing.settled.reject(error);
  }

  return false;
}

// The order of a directory is the disk's own: every name of it is read to find the smallest past "after".
async function readKeys(dir, { after, limit }) {
  const settled = Promise.withResolvers();

  readEntries(dir, {
    after,
    limit,
    names: [],
    settled,
  });

  try {
    const keys = await settled.promise;

    await dir.close();

    return keys;
  } catch (error) {
    await Promise.allSettled([dir.close()]);

    throw error;
  }
}

// The signal is read outside runOnFile: the reason of an abort is thrown as it is, not as a failure of the disk.
async function list(state, { after = null, limit, signal } = {}) {
  assertListOptions({ after, limit, signal });
  signal?.throwIfAborted();

  return runOnFile(STORAGE_OPERATION.LIST, async () => readKeys(await opendir(state.root), { after, limit }), []);
}

function url(state, key) {
  assertStorageKey(key, STORAGE_SIGNATURE.URL);

  return `${state.urlPrefix}${key}`;
}

export function createLocalStorage({ root, publicPath, baseUrl } = {}) {
  assertOptions({ root, publicPath, baseUrl });

  const state = {
    root,
    urlPrefix: `${baseUrl}${publicPath}`,
    rootCreation: null,
  };

  return Object.freeze({
    put: put.bind(null, state),
    get: get.bind(null, state),
    delete: remove.bind(null, state),
    exists: exists.bind(null, state),
    list: list.bind(null, state),
    url: url.bind(null, state),
  });
}
