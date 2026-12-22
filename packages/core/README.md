# kolko core

- [`@activity-logger/core`](src/index.ts) exports graph types, `wouldCreateCycle`, `compareEntities`, `neighbors` and the redaction helpers.
- [`./secret-redaction`](src/secret-redaction.ts) exports `TextSpan`, `visibleRecords`, `filterText` and `selectionPreview`.
- [`./layout`](src/layout/index.ts) exports layout types, center-origin and rail engines, periphery stabilization, Canvas search and date grouping.
