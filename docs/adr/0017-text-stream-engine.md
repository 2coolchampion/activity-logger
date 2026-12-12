# Use Loro for collaborative prose and inline Span anchors

Use `loro-crdt@1.20.0` behind the `TextStream` interface in `@activity-logger/text-stream` for Phase 1. Loro passed all locally verifiable [Step 0 gates](0006-text-streams.md#step-0), so the Yjs fallback was unnecessary. Keep the engine swappable without changing the Postgres projection schema, [action contract](0007-actions.md) or [`seq` log](0005-graph-sync.md).

## Step 0

Local verification covered automated Playwright editing, IME, undo and Span tests in a real browser, deterministic Postgres projection and `#secret` redaction, the Wrangler dry-run bundle budget, WASM initialization and linear memory, and local workerd/Wrangler latency and CPU.

- **Editing.** Mount one to three ProseMirror editors in Chrome, starting with Primary, then a second transclusion of the same stream and a floating Peek. Native typing, selection, clipboard paste, Croatian `čćžšđ` and `ČĆŽŠĐ`, focus switches and Peek focus restoration passed. Queuing remote edits while `view.composing` preserved native IME commit and cancel. Each editor had independent local undo/redo through a Loro `UndoManager` per peer. No cursor jumps, dropped or doubled input or undo of remote edits occurred.
- **Lazy promotion.** Anchor the inclusive first and last characters with Loro Cursor (`side=0`) and Peritext marks (`expand: 'none'`). Convert explicitly between UTF-16 offsets, Unicode scalar indices and UTF-8 offsets. A one-character Span neither drifted nor expanded across adjacent inserts on either side, concurrent edits, combining marks (`e` + U+0301), Croatian diacritics, multibyte emoji (🚀), reload and update replay.
- **Projection and [redaction](0008-secret-redaction.md).** The atomic Postgres upsert and `rebuildProjectionFromStoredSnapshot` after Durable Object `/reload` produced identical plain text, ordered Span IDs, UTF-16 and Unicode scalar ranges and `#secret` markers. Reads with `graph:read` replaced secret Spans with `[REDACTED]` and never returned raw CRDT bytes. Restricted reads clear the label of every Span that intersects a secret range. Reads with `graph:read-secret` and the owner credential returned intact text.

## Workers and Durable Objects

The upload fits both Workers limits (3 MiB Free and 10 MiB Paid). Measure it from `agent-access` with `wrangler deploy --dry-run --config wrangler.step0.jsonc`.

| Upload | Raw | gzip |
| --- | --- | --- |
| `loro_wasm_bg.wasm` | 4,575,417 B (4.36 MiB) | 1,535,224 B (1.46 MiB) |
| `step0-entry.js` | 2,402,511 B (2.29 MiB) | 445,966 B (435.5 KiB) |
| Total | 6,814.38 KiB | 1,934.95 KiB |

Node V8 took 33.8–34.5 ms to compile WASM and 8.3–9.1 ms to instantiate it and create the first `LoroDoc` (about 42.9 ms total against a 400 ms startup CPU ceiling). WASM linear memory grew from 1.31 MiB to 2.06 MiB over 100 edit, promote and reload cycles and stayed at 2.06 MiB over the next 100 (0 B growth).

Each local run covered 100 cycles. Latencies are in milliseconds.

| Operation | In-process workerd p50 / p95 / max | Wrangler, Hyperdrive and Postgres 16 p50 / p95 |
| --- | --- | --- |
| Warm edit | 7 / 10 / 17 | 87.5 / 109.7 |
| Promote | 7 / 11 / 15 | 87.0 / 106.3 |
| Reload (includes SQL rebuild with Postgres) | 1 / 2 / 8 | 58.7 / 70.6 |

- In-process workerd took 1.653 s total and 2,260 ms of process CPU. The snapshot grew from 164 B to 27,658 B. Process peak RSS was 144.55 MiB against an empty workerd baseline of 97.16–131.67 MiB.
- Local Wrangler took 1,415–1,577 ms for the first cold Durable Object projection against a 502 ms hello-world baseline. The maximum individual workerd process peak RSS was 245.61 MiB, 113.95 MiB above the 131.67 MiB hello-world workerd process peak. Each figure represents a single process.

**Live Cloudflare edge memory remains unverified.** The [#94 Guardrails](https://github.com/2coolchampion/activity-logger/issues/94) require checking live Cloudflare edge memory against the limit of 128 MiB per isolate for Workers and Durable Objects before production. Local process RSS cannot establish isolate usage and production Cloudflare credentials were unavailable in this environment.

Owner feedback on typing feel is welcome in the [flagged Step 0 workspace](../../agent-access/README.md#disposable-step-0-text-streams). Work can continue without waiting for it. [#94](https://github.com/2coolchampion/activity-logger/issues/94)

## Reproduce Step 0

Ubuntu 24.04 x86_64 Linux, Node.js v22.23.5, Wrangler 4.169.1 (workerd 1.20261127.1) and PostgreSQL 16.16 (Docker `postgres:16-alpine` through local Hyperdrive). The PWA used Vite 8.4.2, React 19.3.1 and ProseMirror (`prosemirror-state` 1.4.4 and `prosemirror-view` 1.44.3). Playwright 1.66.0 ran Google Chrome 158.0.8127.36.

Run from the repository root. Replace `...` with a disposable Postgres URL.

```sh
# packages/text-stream, include the real Postgres rebuild test
STEP0_POSTGRES_URL=... npm run test:text-stream

# Web, unit tests and Vite build
npm run check:web && npm run test:web && npm run build:web

# Chrome, 7/7 against the Wrangler Durable Object, Postgres 16 and Vite PWA
STEP0_POSTGRES_URL=... npm run test:e2e

cd agent-access
node scripts/step0-benchmark.mjs --in-process
STEP0_POSTGRES_URL=... node scripts/step0-benchmark.mjs

# Existing Worker regression checks, 27/27
npm run check && node --test test/d1-sql-contract.test.mjs && npm test
```
