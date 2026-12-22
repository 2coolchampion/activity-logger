> **Agents MUST NOT read `docs/VISION.md` by default. Only read it when the owner explicitly asks (e.g., brainstorming, roadmap alignment, or reconnecting with long-term direction). Nothing in `docs/VISION.md` is an active requirement or architectural constraint.**

# Possible directions for kolko

1. **Self-hosting.** Build v2 inside v1. Move the work into v2 gradually until it replaces v1.
2. **Empty shell.** Explore moving from React and Vite to TanStack Query and TanStack Start, possibly with React Server Components. Components could declare data and Trait contracts and plug into a minimal kernel for any matching Entity.
3. **Cross-file transclusion.** Use Loro character cursors and spans to reference as little as one character from another Entity. Allow a reference to fork or detach into an independent copy. Save the UX for a dedicated grilling session after daily use reveals what matters.
4. **Code as Entities.** Represent individual code units and their relationships in the graph, with Traits such as `fileType: "ts"`. Compile the graph into a conventional file tree or bundle only as a build target.
5. **Content addressing.** Defer Unison-style hashing of abstract syntax trees (ASTs) and Entities until a concrete limitation in daily work calls for it.
6. **Optional 2D graph.** Start with Command Palette drill-down, Canvas and Peek. Revisit the wire view in `archive/activity-logger-pre-pivot` only if daily use shows a need to see nodes and connections in space.
