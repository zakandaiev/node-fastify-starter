import { listReachedTables } from '#core/cache/index.js';

export function toBumps(tables) {
  return Object.fromEntries(listReachedTables(tables).map((table) => [table, 1]));
}
