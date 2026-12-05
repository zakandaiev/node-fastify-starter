# 19. Offset pagination by default

## Status

Accepted

## Context

The lists of an admin panel show page numbers and a total, and a person jumps to a page. An offset gives that simply, at
the cost of the database reading every row it skips.

## Decision

- `.paginate(payload)` of `createQuery` reads `limit` and `offset`, bounded by `PAGINATION` of
  `src/config/pagination.js` (`defaultLimit` 20, `maxLimit` 100, `maxOffset` 10,000); a value past them is a `422`.
- The server counts the total itself and answers `pagination`: `total`, `limit`, `offset`, `totalPages`, `currentPage`
  and `canLoadMore`; `totalPages` and `canLoadMore` count only the pages a client can reach.
- Every `orderBy` of a `sort` ends with a unique column (`created_at DESC, id DESC`), so no row moves between pages.

## Consequences

- `maxOffset` bounds what a deep page costs.
- A feed without page numbers, such as the inbox, pages by cursor instead: `.paginate(payload, { isCursor: true })`.
