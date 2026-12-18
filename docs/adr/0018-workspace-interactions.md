# Share navigation and commands across Spatial Canvas and Workflows

Spatial Canvas keeps [0011’s layout engine](0011-canvas.md) and two center slots.
Explicit promotion replaces the active slot and closing both leaves the center empty.
The shared Command Palette defaults to Mod+/ for Search and Mod+K for Actions.
Peek preserves the current view. Escape unwinds one layer at a time.

Context-aware shortcuts use a verified, revisioned keymap with bundled defaults
and a session-local draft. This lets owners change bindings while keeping the
pointer route to the palette available for recovery.

A Goal opens a full-viewport Workflow. Back restores the previous camera or
Spatial Canvas. Membership positions and directional connectors belong to the
Goal’s Scope so shared Entities can play different roles in different Goals.
Conditions are descriptive. Only authorized projections may be cached and
offline Workflows are read-only.

Memory Icon replaces the sticker vocabulary in [0013](0013-media.md).
Goal and Workflow describe organization and navigation in the UI. The automated
execution protocol in [0015](0015-playbooks.md) retains its existing semantics
and separate owner consent.
