import { isFunction } from '#utils/type.js';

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
