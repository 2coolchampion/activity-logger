# Working on kolko v1

Read the [README](README.md) for setup and [verification](README.md#verification).

## Invariants

- `./.kolko-data` is the owner's personal workspace. Never seed, reset or test against it. Use temporary directories or `./.kolko-sandbox`.
- Keep data local under `KOLKO_DATA_DIR`. Test with temporary directories. The server has no authentication.
- Preserve Entity identity across parents. Reject self-links and containment cycles. Root Nodes are explicitly marked.
- Keep one Loro Text Document per Entity. Preserve revision checks and update the snapshot, plain text and FTS5 index together.
- Edit on the Canvas, preview in the PeekStack and let Esc dismiss one layer at a time.

## Workspaces and checks

`packages/core` owns graph types, Canvas layout and Loro text documents. `packages/server` owns HTTP, SQLite and blobs. `web` owns the React UI. `scripts/dev.mjs` starts both servers.

From the root, run `pnpm run check:core` and `pnpm run test:core`, substituting `server` or `web` for the workspace under test. For browser flows, run `pnpm run build:web && pnpm run test:e2e`.

Use the [domain guide](docs/agents/domain.md) for terms and decisions, the [skills index](.agents/skills/INDEX.md) for workflows and the [issue tracker guide](docs/agents/issue-tracker.md) for GitHub work.

> **Agents MUST NOT read `docs/VISION.md` by default. Only read it when the owner explicitly asks (e.g., brainstorming, roadmap alignment, or reconnecting with long-term direction). Nothing in `docs/VISION.md` is an active requirement or architectural constraint.**
