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

// Under the working directory, where .env is read from: a process started elsewhere, such as a worker a test spawns,
// keeps its files apart, and the storage cleanup of one database never meets the files of another.
export const workPath = Object.freeze({
  upload: nodePath.resolve('upload'),
});

export function resolvePath(...segments) {
  return nodePath.resolve(ROOT, ...segments);
}
