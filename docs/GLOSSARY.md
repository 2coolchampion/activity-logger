# kolko v1 glossary

## Graph

- **Entity** — An item with a stable identity, title, text, Traits and an optional Blob.
- **Trait** — A freeform key and value on an Entity, such as `fileType` set to `ts`.
- **Edge** — A directed relationship between Entities. The default `contains` Edge points from parent to child.
- **Root Node** — An Entity marked as a starting point for browsing, even if it has parents.
- **Backlink** — An incoming Edge viewed from its target, leading back to its source.

## Storage

- **Text Stream** — An Entity’s editable body, stored as a Loro CRDT with a plain-text projection and revision number.
- **Blob** — A file attached to an Entity. Each Entity can hold one attachment.
- **`KOLKO_DATA_DIR`** — The environment variable selecting the directory for the local database and attachments.

## Workspace

- **Canvas** — The main surface for recent work, Root Nodes and editing one or two Entities.
- **PeekStack** — Nested read-only previews that preserve the current Canvas.
- **Command Palette** — The keyboard-accessible menu for browsing children, searching the graph and running actions.
