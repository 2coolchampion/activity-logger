# kolko core

- [`@kolko/core`](src/index.ts) exports [graph types and cycle detection](src/graph.ts) and [`TextDocument`](src/text/loro-adapter.ts). Each Entity shares one ID and one Text Document across all parents. Each document wraps a Loro snapshot. Character cursors anchor spans across edits and replay.
- [`@kolko/core/layout`](src/layout.ts) exports `layoutCanvas` and `LayoutPlacement`. The web app supplies Entity IDs in display order.

Run `pnpm run check:core` and `pnpm run test:core` from the repository root.
