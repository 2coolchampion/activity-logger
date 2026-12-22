# Share Entities across paths and keep previews separate

An Entity has freeform Traits and can have multiple parents so every path reaches the same content. The server rejects self-links and guards against cycles in the `contains` DAG. Backlinks show incoming Edges, and explicitly marked Root Nodes give browsing a starting point.

Edit on the Canvas and follow links in the PeekStack without losing your place. The Command Palette supports drill-down from Root Nodes and global FTS5 search. Exclusive shortcut scopes with `@tanstack/react-hotkeys` keep Esc local to one layer at a time, from a field or palette through nested previews to the active card.
