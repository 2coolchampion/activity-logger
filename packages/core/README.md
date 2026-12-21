# Activity Logger core

`@activity-logger/core` defines the [action registry](src/actions/index.ts) shared by the web client, CLI, HTTP and MCP. The [Worker](../../agent-access/README.md#graph-services-in-the-existing-worker) filters discovery and supplies live permissions. The [Postgres store](src/postgres/index.ts) checks those permissions again during execution and replay.

## 1. Setup & Migrations

Run `npm ci` at the repository root with Node.js 22.18 or later. From `packages/core`, run the typecheck and focused contract tests without a database.

```sh
npm run check
npx vitest run test/library.test.ts test/playbooks.test.ts
```

For integration tests, point `DATABASE_URL` at disposable PostgreSQL 16 with pgvector 0.7 or later. CI uses `pgvector/pgvector:pg16`. Run `npx vitest run test/library-postgres.test.ts` for media, search, runner and deployment coverage.

Before enabling the Worker, [run the shared migrations](../../agent-access/README.md#optional-entity-actions) on a dedicated direct connection. Keep Hyperdrive out of migration traffic.

- [`runCoreMigrations`](src/migrations/index.ts) records exact filenames in `core_schema_migrations`. Preserve applied filenames and history on upgrades.
- Migration 0007 creates the vector extension in `public` if absent and fails if it is unavailable. The extension must outlive the isolated test schemas.
- Migration 0008 adds Playbook run evidence. Apply it before exposing Playbook actions.

Use one `PostgresActionStore(client, provider)` per request. Call `executeAction` without an outer transaction. Upload verification, query embedding and execution intent can require separate authorization and transaction steps. Publish `store.syncSeq` only after commit.

## 2. Library, Media & Hybrid Search

The [library module](src/actions/library.ts) exports `libraryActionModule`, `LibraryItem` and `SearchHit`. Remove its actions from discovery when the library is disabled. The store needs a [`LibraryProvider`](src/actions/library-provider.ts) with a live `enabled()` check. Check provider consent and administrator access independently. Grant `media:write` separately. See the [Worker setup and shutdown procedures](../../agent-access/README.md#library-media-and-hybrid-search) for bindings and feature flags.

### Private media and enrichment

1. Stage the digest, byte length and MIME type with `media_stage`. Upload within five minutes. On `media_finalize`, verify the actual bytes, pin the verified version and make promotion to immutable tenant-local storage safe to repeat. Clean up abandoned staging objects separately from shared originals.
2. Return authenticated Worker routes from `media_read`. On every GET, call `store.resolveMedia(auth, entityId, variant)` before streaming or transforming bytes. Serve SVG with a sandbox CSP and render it only as a bitmap.
3. If a receipt has a `job_id`, schedule `store.processEnrichmentJob(auth, job_id)` after commit on a fresh connection and publish its final sync sequence. Recheck connection, consent and source state across provider calls. Stale jobs may stop without writing. Never log provider inputs, outputs, errors, URLs or credentials.
4. To resume or refresh, call `enrichment_retry` with the latest `base_revision`. Include `text_revision` to backfill the masked projection of an existing non-journal stream. Edits invalidate the stream until reindexing. A failed refresh retains previously permitted facts.

### Offline projections and retrieval

Graph sync sends managed Trait invalidations with empty data. On sync and reconnect, replace the authorized offline projection from paged `source_list` results. Use `source_get` for ordered children. Before showing recommendations, purge missing rows and their previews, transcripts, facets, vectors and co-open history. Keep behavioral history on the device.

Offline access reflects the last authorized sync. Clear local data on logout, account change or feature shutdown. Disabling features retains originals. Search masks protected inputs even for secret readers. A changed Span, missing projection, hidden parent or excluded contributing turn suppresses affected derivatives.

Start with lexical search. Before enabling embeddings, run [`recallGate`](src/search-ranking.ts) on labeled Croatian, English, code and visual trials. Each group must reach recall@5 of at least 0.8 and match or beat lexical recall@5. Deterministic fixtures only verify the integration. Configure `SEARCH_RECALL_CONFIG` with a measured model, version and dimension tuple. EmbeddingGemma uses 512 dimensions. The BGE-M3 text fallback uses a separate 1024-dimensional index. Reindex when changing spaces. Missing query vectors fall back to lexical search.

### Memory Icons (Candy)

Restrict policy changes, proposals and rollback to authorized operators. Manual choices lock the silhouette. Only the fixed genai-v1beta adapter is eligible for a synthetic single-image canary. The provider verifies single-image decoding and alpha. Reconfiguration invalidates outstanding trials. Rollback blocks immediate reproposal of the reverted model.

Use `candy_status` for a bounded audit and `candy_history` for run IDs when Playbooks are enabled. Paid jobs then also require execution consent, administration and media write access. Never reclaim a dispatched paid job. Keep the maximum charge reserved when actual spend is unknown. Reconfigure abandoned trials before starting another. Local doubles cannot establish billing or provider quality.

## 3. Playbooks, Runner & Skill Views

Default registries omit [`playbookActionModule`](src/actions/playbooks.ts). Register `read_skill` for enabled readers. Other module actions require a connection-specific execution grant. The store checks `playbooksEnabled` and, for execution, `canExecutePlaybooks`. Owner mode and secret access always retain the export mask.

### Define, preview and deploy a runner

1. Use `schema_apply` and `trait_set` for numeric `runner.quota` and the other [runner fields](src/views/index.ts). Target a policy Entity from a Resolver Slot. Order the policy's outgoing `runner_candidate` Edges and add a fallback runner for exhaustion.
2. Call `playbook_define` with a new `operation_id`, the primary runner as `sensor_id`, the policy as `policy_id`, the Container as `view_id` and an optional `scope`. Definition requires `schema:write` and provisions the inbox and managed fact, delivery, health and evidence schemas. Refresh and delivery need no schema grant. Category markers support separate versioned custom Traits alongside legacy Candy data.
3. Call `playbook_preview` with `playbook_id`, the same Scope and an optional hypothetical `quota`. The Scope overlays global fields. Preview reserves no run. Only the current View can be deployed. The quota Sensor reads the canonical numeric Trait in Postgres without contacting a billing service.
4. Pass the preview's `revision` as `base_revision` with `source_revision`, Playbook ID, Scope and a new `operation_id` to `sensor_refresh`. Preview again and pass both fresh revisions and a new operation ID to `playbook_deploy`. Facts expire after five minutes. Pending work older than 30 seconds shows failed health.
5. Read the authorized compiled JSON with `playbook_delivery`. Replay a decision with `playbook_history` and its `run_id`. Retry lost responses with the same operation, actor and connection.

The [runner](src/postgres/playbooks-runner.ts) accepts one policy per View. The Sensor supplies the quota event through `triggers` and the quota input through `feeds`. Each `transition` targets that policy with event `quota`, a nonnegative priority and guard `always`, `available` or `exhausted`. Lowest eligible priority wins. Tied winners fail. Each request executes at most one transition.

All effective Resolver Slots must bind the same policy, with the Sensor among its candidates. The executor must be the provisioned inbox and the resource must have purpose `view`. Graph values cannot select URLs or executables.

### Recovery and evidence

The first transaction reserves the operation and records intent. Dispatch, inbox replacement, evidence, health and the receipt commit together. Recovery resumes intent or returns the completed receipt. Revisions bind all candidates, Scope, graph definitions, fact and destination version.

The job pins the plan, ordered lazy log Entity references and a digest over the plan and recorded steps. Managed Traits protect evidence from graph writes. Eager health invalidation prompts a fresh authorized projection. History survives rule edits while all original dependencies remain permitted. Unverified traces return a diagnostic. Standalone event, model and time summaries cannot establish execution.

### Compile and deploy a skill

Set `#skill` with string `name`, `description` and `version` fields and a `triggers` array of strings. Supply content through the canonical text stream, an active imported text document or a string `skill.content` Trait. The View appends resolved slot instructions and ordered includes or transclusions. Only root `has_resource` Edges with a single `relative_path` property produce files. Scripts remain inert UTF-8 text. Uncertain or protected dependencies, including protected Spans, suppress the entire export.

Call `read_skill` with `skill_id` and optional `scope`. The manifest includes `SKILL.md`. The digest hashes the JSON array of ASCII-sorted path and SHA-256 pairs. Limits are 64 resources, 256 KiB total and eight path components. The compiler visits at most 128 nodes and rejects cycles.

The [trusted directory adapter](../../tools/README.md) handles the filesystem and interruption recovery.

1. Call `authorize_skill_deployment` with destination `harness` and optional installed and recovery references. Each contains the original operation ID, release ID, digest, lineage and source revision. The store verifies each successful trace and current access to its pinned dependencies. Updates may change the resource graph. Rollback must identify the installed release's predecessor.
2. Call `skill_deployment_step` with a new operation UUID, configured binding hash, verb, expected installed release, optional recovery reference, proposed release and live source revision. The `dispatch` step commits intent, then rechecks the compiler and persisted trace in a second transaction. Only the first verified dispatch can activate.
3. Reconcile `success` or `failure` against the actual filesystem pointer with the same payload and operation ID. Terminal reports are idempotent. The Worker cannot observe the local filesystem.
