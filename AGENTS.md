# Working on kolko v1

Read the [README](README.md) for setup and [verification](README.md#verification).

## Invariants

- Keep data local under `KOLKO_DATA_DIR`. Test with temporary directories. The server has no authentication.
- Preserve Entity identity across parents. Reject self-links and containment cycles. Root Nodes are explicitly marked.
- Keep one Loro Text Stream per Entity. Preserve revision checks and update the snapshot, plain text and FTS5 index together.
- Edit on the Canvas, preview in the PeekStack and let Esc dismiss one layer at a time.

## Workspaces and checks

`packages/text-stream` wraps Loro. `packages/core` owns graph and layout helpers. `packages/server` owns HTTP, SQLite and blobs. `web` owns the React UI. `scripts/dev.mjs` starts both servers.

From the root, run `npm run check:core` and `npm run test:core`, substituting `text-stream`, `server` or `web` for the workspace under test. For browser flows, run `npm run build:web && npm run test:e2e`.

Use the [domain guide](docs/agents/domain.md) for terms and decisions, the [skills index](.agents/skills/INDEX.md) for workflows and the [issue tracker guide](docs/agents/issue-tracker.md) for GitHub work.

> **Agents MUST NOT read `docs/VISION.md` by default. Only read it when the owner explicitly asks (e.g., brainstorming, roadmap alignment, or reconnecting with long-term direction). Nothing in `docs/VISION.md` is an active requirement or architectural constraint.**
