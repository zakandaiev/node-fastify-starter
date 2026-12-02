import { AsyncLocalStorage } from 'node:async_hooks';

const contextStorage = new AsyncLocalStorage();

export function createContext({
  config,
  log,
  db = null,
  redis = null,
  cacheRedis = null,
  jwt = null,
  storage = null,
  realtime = null,
  requestId = null,
  transaction = null,
} = {}) {
  if (!config) {
    throw new TypeError('createContext({ config, log }) requires config');
  }

  if (!log) {
    throw new TypeError('createContext({ config, log }) requires log');
  }

  return Object.freeze({
    config,
    log,
    db,
    redis,
    cacheRedis,
    jwt,
    storage,
    realtime,
    requestId,
    transaction,
  });
}

export function runInContext(context, fn) {
  if (!context) {
    throw new TypeError('runInContext(context, fn) requires a context');
  }

  if (typeof fn !== 'function') {
    throw new TypeError('runInContext(context, fn) requires a function');
  }

  return contextStorage.run(context, fn);
}

export function getContext() {
  const context = contextStorage.getStore();

  if (!context) {
    throw new Error('No active context: wrap the call in runInContext(context, fn)');
  }

  return context;
}

// For code that also runs where no context is, such as a listener of a socket event: null there.
export function findContext() {
  return contextStorage.getStore() ?? null;
}

// A socket keeps the context it was opened in for every event it ever emits, reconnects included:
// one opened inside a request would hand that request's context to all of them.
export function runOutsideContext(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('runOutsideContext(fn) requires a function');
  }

  return contextStorage.exit(fn);
}
