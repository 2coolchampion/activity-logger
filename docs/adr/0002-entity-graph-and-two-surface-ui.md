# Share Entities across paths and keep previews separate

An Entity has freeform Traits and can have multiple parents so every path reaches the same content. The server rejects self-links and guards against cycles in the `contains` DAG. Backlinks show incoming Edges, and explicitly marked Root Nodes give browsing a starting point.

The [Entity card](../../web/src/entity/EntityCard.tsx) supports editing on the Canvas and read-only previews in the PeekStack. Both views use the same Entity ID. The Command Palette supports drill-down from Root Nodes and global FTS5 search. Esc leaves a field or dismisses one layer at a time, from the palette through nested previews to the active Canvas pane.
