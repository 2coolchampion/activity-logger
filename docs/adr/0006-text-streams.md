# Isolate collaborative prose in one stream per text-bearing Entity

Every transclusion addresses the same text stream, coordinated by a Durable Object for that Entity across web, MCP and accepted Android edits. Limit CRDTs to prose and inline anchors behind a swappable `TextStream` interface, preserving [structured revision checks](0005-graph-sync.md) and the [existing Android snapshot contract](0004-android-bridge.md). Loro is the first candidate for stable character boundaries and non-interleaving edits, subject to Step 0. [#85](https://github.com/2coolchampion/activity-logger/issues/85) · [#86](https://github.com/2coolchampion/activity-logger/issues/86)

## Step 0

Before building the full sync stack, test on a branch of the real app. [#87](https://github.com/2coolchampion/activity-logger/issues/87) supersedes the standalone prototype and retains these checks.

- Verify smooth ProseMirror typing, selection, paste, Croatian `čćžšđ`, IME and independent undo/redo across one to three mounted editors.
- Promote one character using Loro Cursor and Peritext boundaries. Adjacent edits must leave the Span intact and its projected redaction markers accurate.
- Measure WASM bundle size, cold start and memory in Workers and Durable Objects against the 128 MB isolate limit.

If blocked, switch to Yjs behind `TextStream` without changing Postgres or the sequence log.

## Persistence

Persist compact binary state alongside a deterministic Postgres plain-text projection with Span offsets for SQL, search and [redaction](0008-secret-redaction.md). Reconcile partial promotion failures across stream anchors and graph commits using idempotent operation IDs, a durable outbox and coordinator retries.
