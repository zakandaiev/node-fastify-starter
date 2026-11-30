# 15. Schemas as JSON Schema in .js modules

## Status

Accepted

## Context

The same fields serve the validation of requests, the serialization of answers, the API docs and the filters and
sorting of lists. Described more than once, they drift apart.

## Decision

- An entity is described once, in `src/schemas/entity/<name>.js`, as plain JSON Schema (draft-07) with the exports
  `properties`, `filters`, `sort`, `unique` and `example`; the factories of `#schemas/common/field.js` make its fields.
- A schema is a `.js` module, so it imports lengths, limits and closed lists instead of copying them. `createSchema()`
  builds the schemas of routes from it.
- A JSON body is checked without coercion; the query, the path, the headers and the text of a form are coerced. A
  request string with `pattern` or `format` needs a `maxLength`, or the start fails.

## Consequences

- One edit of an entity schema changes the validation, the answer, Swagger, the `WHERE` of its filters and the
  `ORDER BY` of its sorting together.
- A value that a unique index refuses is a `422` on the field `unique` names, with no code in the route.
