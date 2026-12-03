import { isFunction } from '#utils/type.js';

// What a module keeps in the memory of a process for each app of it, under the client of Redis of the app: two apps of
// one process keep theirs apart. Without Redis (a script, a test) it is kept under the database of the context.
export function createAppMemory(create) {
  if (!isFunction(create)) {
    throw new TypeError('createAppMemory(create) requires a function that makes the memory of one app');
  }

  const memories = new WeakMap();

  function getMemory(owner) {
    if (!memories.has(owner)) {
      memories.set(owner, create());
    }

    return memories.get(owner);
  }

  function findMemory(services, signature) {
    const owner = services?.redis ?? services?.db ?? null;

    if (owner === null) {
      throw new TypeError(`${signature} requires the redis or the db of a context: what the process knows is kept for them`);
    }

    return getMemory(owner);
  }

  return Object.freeze({ getMemory, findMemory });
}
