# Redact secrets before returning or rendering content

A public paragraph can contain a private Span. Apply the same deterministic `#secret` filter to Containers, Entities, Trait values and inline Spans before Streamer Mode rendering and server-side for MCP, including search and selections. Default `graph:read` excludes secrets regardless of the active UI mode, and only explicit `graph:read-secret` consent lifts that restriction. [#86](https://github.com/2coolchampion/activity-logger/issues/86) · [#90](https://github.com/2coolchampion/activity-logger/issues/90)

Preserve anchor markers in the plain-text projection so the server can redact just the protected range. Never send raw CRDT snapshots to restricted callers.
