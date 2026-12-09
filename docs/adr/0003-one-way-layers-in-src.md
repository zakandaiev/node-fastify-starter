# 3. One-way layers in src

## Status

Accepted

## Context

The app grows by modules that `npm run make:module` writes. Without a fixed place for each kind of code and one
direction of imports, logic gets written twice and the core starts to depend on a module.

## Decision

- `src/` has one folder per kind of code: `utils/`, `config/`, `enums/`, `schemas/`, `core/`, `modules/`, `plugins/`
  and `routes/` ([README.md](../../README.md#folders) tells what each holds).
- Imports go one way, `utils` ← `config` and `enums` ← `schemas` ← `core` ← `modules` ← `routes`, through aliases
  named after the folders; ESLint refuses `../` and an upward import (`config` and `enums` may import `#schemas/`).
- A new alias goes into `imports` of `package.json`, `jsconfig.json` and `ALIAS_MAP` of `eslint.config.js` at once.

## Consequences

- Look in [CORE-API.md](../CORE-API.md), `src/utils/` and `src/core/` before you write a function, and extend what is
  close with a parameter instead of copying it.
- The core never imports a module: what a module adds is a record of a registry of the core, and a handler of the worker
  joins `src/modules/handlers.js` ([34](0034-registries-for-providers-channels-and-storage.md)).
