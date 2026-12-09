import nodePath from 'node:path';

const ROOT = nodePath.resolve(import.meta.dirname, '../..');

export const absPath = Object.freeze({
  root: ROOT,
  src: nodePath.join(ROOT, 'src'),
  core: nodePath.join(ROOT, 'src/core'),
  util: nodePath.join(ROOT, 'src/utils'),
  schema: nodePath.join(ROOT, 'src/schemas'),
  plugin: nodePath.join(ROOT, 'src/plugins'),
  route: nodePath.join(ROOT, 'src/routes'),
  migration: nodePath.join(ROOT, 'migrations'),
  public: nodePath.join(ROOT, 'public'),
});

// The working directory, not ROOT: the storage cleanup of one database must never meet the files of another, such as
// those of a worker a test spawns elsewhere.
export const workPath = Object.freeze({
  upload: nodePath.resolve('upload'),
});

export function resolvePath(...segments) {
  return nodePath.resolve(ROOT, ...segments);
}
