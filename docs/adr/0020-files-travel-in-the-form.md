# 20. Files travel in the form with the other fields

## Status

Accepted

## Context

A file belongs to the row that names it: the row and its file change together, and a file no row names is waste.

## Decision

- A route with the option `files` takes its fields as JSON or as `multipart/form-data`, under one body schema. There is
  no upload route and no table of files.
- The row keeps the storage key of its file in a column (`users.avatar_key`), and the API gives its URL (`avatarUrl`).
  The core tells the type by the bytes, encodes an image again without metadata and stores it under a new UUIDv7 key.
- The handler runs its service through `commitUploadedFiles(request, run)`: the files stay once the service has
  committed, and a request that fails removes them.

## Consequences

- Every column that holds a storage key is listed in `STORAGE_KEY_COLUMNS` of `src/enums/table.js`: `storage.cleanup`
  removes a file older than a day that no listed column names.
- Files are served at `GET /upload/:key` without auth, or from S3 at a signed address: the address is the capability,
  and its content never changes.
- [RECIPES.md](../RECIPES.md#add-a-file-field-to-a-route) adds a file field to a route.
