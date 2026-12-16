# Activity Logger agent access

The production Worker serves MCP over the accepted text revisions in `primary-journal`. The phone owner enables Cloud Sync and activates the verified private upload before agents can access the journal. D1 holds the synced journal and query approvals. Workers KV holds OAuth state. [Android Cloud Sync setup](../README.md#turn-on-cloud-sync-and-agent-access)

## Connect an agent

1. Add the remote MCP endpoint `https://activity-logger-agent-access.franvidicek.workers.dev/mcp` in your client and start OAuth sign-in. Request `notes:synced-query` for reads and `offline_access` if you want a connection that can refresh for a 30-day grant. Enter the owner access code on Activity Logger's consent page and let the browser return to the client.
2. To enable writes, explicitly approve `notes:synced-write` when requested or select **Allow creating and editing synced notes** on the consent page when connecting for reads. The scopes can be granted together.
3. For reads, call `request_synced_notes` with a date range, date field and time zone. Open its `approval_url` when the request is pending. The owner can choose **Approve once**, **Deny**, or **Grant 30 days** for that connection. Use **Manage synced-text access** to review and revoke grants.

Use the approved `execution_id` with `list_synced_notes` for paged previews and `get_synced_notes` for full text by reference. Connections granted both scopes also receive the note ID and revision needed for edits. `create_synced_note` and `edit_synced_note` attribute writes to the connection. Edits require the current base revision. Retry the same write with the same operation ID.

Each MCP tool declares an `outputSchema` and returns successful results as `structuredContent` plus equivalent JSON in a text content block for clients that consume text.

## Deploy and migrate production

From `agent-access/`, install dependencies with `npm ci` and sign in to the owner's Cloudflare account with `npx wrangler login`.

1. Copy the deploy template to the ignored `wrangler.deploy.jsonc`. Fill in the account ID and the IDs of the existing D1 database `activity-logger-release-sync` (`RELEASE_SYNC`) and OAuth KV namespace (`OAUTH_KV`). Keep the Worker name `activity-logger-agent-access`, `RELEASE_SYNC_JOURNAL=primary-journal`, and the template's release sync settings. `PUBLIC_ORIGIN` must match the Android sync client origin without a trailing slash. [Deploy template](wrangler.deploy.example.jsonc) · [Android sync client](../app/src/main/java/io/github/twocoolchampion/activitylogger/FirstPhoneStagingClient.kt)
2. Review and apply the pending `RELEASE_SYNC` migrations before deploying. The ordered production history lives in `fixture-migrations/` and runs from `0001` through `0013`.

   ```sh
   npx wrangler d1 migrations list RELEASE_SYNC --remote --config wrangler.deploy.jsonc
   npx wrangler d1 migrations apply RELEASE_SYNC --remote --config wrangler.deploy.jsonc
   npx wrangler deploy --config wrangler.deploy.jsonc
   ```

3. For initial provisioning of an empty production database, insert the inactive journal manifest after applying migrations. Set `OWNER_ACCESS_CODE` in the Worker secret store if it has yet to be provisioned.

   ```sh
   npx wrangler d1 execute RELEASE_SYNC --remote --config wrangler.deploy.jsonc \
     --command "INSERT OR IGNORE INTO synced_fixture_journals (journal, active) VALUES ('primary-journal', 0)"
   npx wrangler secret put OWNER_ACCESS_CODE --config wrangler.deploy.jsonc
   ```

4. Verify `/health`, OAuth sign-in, and a scoped MCP query against the activated journal. Use a disposable D1 database and KV namespace for local test data.

## Phase 1 in the existing Worker

The deployment still uses `activity-logger-agent-access`, [src/index.ts](src/index.ts) and one `/mcp` resource. OAuth 2.1, PKCE, client metadata, connection identity and owner sessions share `OAUTH_KV`. The installed phone still uses `/v1/journal-staging/*` with `RELEASE_SYNC_STAGING=true` and `RELEASE_SYNC_READS=true`. Keep `primary-journal` on D1 until a separately approved cutover. Android sends whole-note snapshots with revision checks. Character-level collaboration runs in the web text service.

The typed web client, HTTP endpoint, CLI and MCP use the [same action registry](../packages/core/src/actions/index.ts). The Worker rechecks the tenant, connection, exclusions, expiry, revocation and current permissions on retries. Successful tool calls use strict Zod output schemas and equivalent JSON text and structured results. Discovery is private and scope-filtered. With all graph bindings, `graph:read ui:context` exposes 15 tools. Additional write and legacy scopes add their own tools.

| Additive scope | Permitted work |
| --- | --- |
| `graph:read` | Read projected text, search, traverse, inspect dependencies, compile Views and read `activity://schemas`. |
| `graph:read-secret` | With `graph:read` and separate owner consent, include protected data. Restricted clients receive redacted projections and cannot open binary text sockets. |
| `graph:write` | Change Entities, Traits, Edges and text, promote Spans and update Containers subject to action permissions. |
| `schema:write` | Publish and roll back schemas. Server privacy checks survive rollback. |
| `ui:context` | With `graph:read`, read current permitted context and `activity://ui/focus`. |
| `ui:control` | Request focus on an active Canvas. |

These scopes leave `notes:synced-query`, its per-connection approvals, `notes:synced-write` and `offline_access` intact. A graph grant alone cannot open an approved note query.

### Optional Entity actions

Keep `GRAPH_ACTIONS_ENABLED` set to `"false"` until the graph database is ready. When deploying without Hyperdrive, remove the placeholder `hyperdrive` entry. Existing journal access uses only D1 and OAuth KV.

For graph access, use a dedicated Postgres 16 database or schema for this single-owner deployment. Run the following from the repository root with `DATABASE_URL` pointing to the direct Postgres endpoint on port 5432.

```sh
node --input-type=module <<'JS'
import { runCoreMigrations } from '@activity-logger/core/migrations';
import { withPgClient } from '@activity-logger/core/postgres';
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
await withPgClient(process.env.DATABASE_URL, runCoreMigrations);
JS
```

Bind `GRAPH_DB` to Hyperdrive for that database and set the flag to `"true"`. The first successful graph sign-in assigns the deployment's owner tenant. Subsequent sign-ins after an owner-code change retain this tenant and advance its credential epoch. The Worker rejects old owner hashes immediately.

OAuth clients request the existing `/mcp` resource for both MCP and HTTP actions. Discover permitted actions with `GET /v2/actions`. Send JSON to `POST /v2/actions/:name` and reuse the same operation ID and payload when retrying a write. Reading secrets requires explicit consent for both `graph:read` and `graph:read-secret`. Owner web sessions use a same-origin login and a 12-hour secure cookie.

### Graph sync preview

Run the core migrations before enabling graph actions. Bind `TENANT_SYNC` and apply its Durable Object migration from the deployment example. The runtime role needs read access to `graph_sync_records`, select/insert/update access to the new sync tables, and delete access to `traits` and `edges`. Reserve log pruning for the maintenance role. Call `compactSyncLog(tenantId, seq)` on a dedicated Postgres client to prune through a committed sequence.

Serve the built web workspace and Worker routes on one origin. With Static Assets `html_handling: "auto-trailing-slash"`, `/index.html` redirects to `/` with HTTP 307. Keep `/` directly available with HTTP 200. The service worker rejects redirects during precaching because Chrome cannot use a redirected response for an offline navigation.

Open `/?sync=1` and sign in with the owner code. The preview uses the owner's default scope without secret access. The first online visit installs the static shell for offline reloads. IndexedDB stores the replica, pending edits and unresolved conflicts. Session expiry pauses sync and preserves drafts for sign-in under the same policy. Rejected edits remain available to copy or discard while other edits continue syncing. Signing out or changing the read policy invalidates that tenant's previous partition, including pending edits.

Discover the extended HTTP actions with `GET /v2/actions?sync=1` and invoke them with `POST /v2/actions/<name>?sync=1`. Default HTTP and MCP return structured conflict and missing-record receipts for `entity_update`. For `schema_apply`, pass `base_version: 0` to require creation or the observed active version for replacement. Omitting it preserves unconditional publication. For `trait_put`, omit `base_revision` or use zero for creation. Supply the observed revision for edits. Retry transport failures with the identical operation ID and body. A successful write includes `X-Sync-Seq`. On HTTP 409, compare `details.serverSnapshot` with the local draft before retrying with a fresh operation ID and the current revision.

Pull `GET /v2/sync?after=0` for bootstrap. Persist each page with its cursor, using `snapshotSeq` or `nextSeq` until caught up to `latestSeq`. Restart from zero on a policy change or `refreshSnapshot`. Use a separate cursor per entity filter. A filtered pull can return a replacement snapshot when an entity outside the filter becomes hidden, deleted or visible again. Replace the whole filtered snapshot to drop stale references. Fetch lazy traits with `GET /v2/sync/lazy?entity_id=<uuid>`. A tick on `/v2/sync/ws` only prompts a pull. Always pull on reconnect.

Run `npm run build:web` at the repository root, then `npm run test:e2e -- t4-graph-sync.spec.ts` in `web/` with the disposable Postgres service described below and Chrome installed.

### Live text and Span promotion

Apply migration 0004 before enabling the graph routes. Bind both `TEXT_STREAMS` and `TENANT_SYNC` using the deployment template. Grant the runtime role SELECT on the replacement `graph_sync_records` view, `text_projection_integrity` and `text_projection_state`, plus SELECT, INSERT and UPDATE on `entity_text_streams`, `entity_text_spans` and `text_stream_commits`.

Open `/?text=1` on the same origin, sign in with explicit secret access and create or select an Entity. The two editors share a stream and keep separate undo histories. Select a character to promote a Span. Streamer Mode replaces the live editors with read-only filtered projections. The tab keeps unacknowledged changes in session storage for reconnect and reload. Sign out after the changes finish syncing.

Use `text_read`, `text_search`, `text_patch` and `text_promote` through the existing action clients or MCP. A first patch starts at revision 0. Write offsets are half-open UTF-16 ranges in the caller's projection. Restricted callers cannot change a redaction marker. Retry a write with the same operation ID and payload. A 409 requires reading the new revision and reviewing the range. A 503 `projection_pending` means no verified projection is available. This includes an Entity that has never received a patch. The coordinator retries interrupted commits by alarm. A persistent integrity failure requires investigation before returning text.

### Live Canvas presence

Bind `UI_PRESENCE` with the `t12-v1` migration from the deployment example. With graph actions enabled, sign in at `/?sync=1` and open `/?canvas=1&presence=1` on the same origin. The Canvas demo uses browser-local IDs such as `local:field`. Opening `/?canvas=1` alone keeps the demo offline.

The active tab sends bounded snapshots over `/v2/presence/ws?tab=<uuid>` after 400 ms of inactivity. The same owner session can update that socket through `POST /v2/presence/heartbeat?tab=<uuid>`. Blurring the tab clears its snapshot. Streamer Mode stays attached to each open socket across blur and focus changes. A mask on any tab blocks Phase 3 execution and capture until that tab sends an unmasked snapshot or disconnects. Disconnecting removes the session. A snapshot expires after five minutes without activity. The Worker uses socket attachments for presence and reads graph permissions and projections when serving actions.

- `get_ui_context` and the MCP resource `activity://ui/focus` require `ui:context` and `graph:read`. Both report the snapshot age. Stale or absent context contains no excerpt.
- `focus_ui_entities` requires `ui:control`. Pass one or two IDs, for example `{"entity_ids":["local:route"]}`. A result of `dispatched` means the command was sent. The tab checks local visibility again before navigating. Other results are `target_unavailable` and `no_active_tab`.
- Private details and targets require secret access on both connections and Streamer Mode off. To enable secret access for the owner session, sign in through `/?text=1` with explicit secret access.

### Offline Canvas and runner preview

Open `/?canvas=1` for the browser-local sample journal, recursive Peeks, spatial paste, nested Mini-Apps, Candy materials and Deletion Impact Check. Use `/?views=1` for the local two-View runner fixture. Both can reload offline after the production shell installs. They use separate fixtures. The Worker compatibility test copies approved synthetic text into graph storage and attaches both transclusions and runner slots to the same two consumers. The Android bridge suite separately exercises migrated notes.

## Run local checks and tests

Use Node.js 22.18 or later and Chrome. From the root, point both variables at a disposable Postgres 16 instance with schema and login role creation privileges. The example uses the CI service credentials. The SQL rebuild test needs `STEP0_POSTGRES_URL` explicitly.

```sh
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
export STEP0_POSTGRES_URL="$DATABASE_URL"
npm ci
(cd agent-access && npm ci)
npm run check:text-stream && npm run test:text-stream
npm run check:core && npm run test:core
npm run check:web && npm run test:web && npm run build:web
npm run test:e2e
```

The browser suite starts local servers. Set `PLAYWRIGHT_CHROME_PATH` if Chrome is outside `/usr/bin/google-chrome`. For Worker verification from `agent-access/`, use the same environment.

```sh
npm ci
npm run check
node --test test/d1-sql-contract.test.mjs
npm test
```

- `npm run check` runs `wrangler types --check`, strict TypeScript (`tsc --noEmit`), Biome v2, Knip, and dependency-cruiser.
- The fast D1 contract suite uses in-memory SQLite to replay migrations and verify journal SQL.
- After binding changes run `npm run types:generate` in `agent-access/` and review the local, deploy and query-fixture declarations together.
- `npm test` runs the full suite, including disposable local Wrangler tests for OAuth, MCP, and the journal lifecycle.

## Disposable Step 0 text streams

Run `node scripts/step0-benchmark.mjs` from `agent-access/` with the disposable Postgres instance configured in `wrangler.step0.jsonc`. This starts a temporary local Worker on port 8794 and creates a random benchmark stream in the disposable database. The checked-in token is public and intended only for local testing. Keep the disposable config off public networks.

Use `node scripts/step0-benchmark.mjs --in-process` for a standalone workerd run with in-memory DO storage, including two WebSocket editors. This mode omits Postgres and HTTP startup. Both modes measure WASM initialization separately in Node V8 using the emitted module. Linux process RSS and VmHWM include the runtime and all isolates, so they cannot establish compliance with the 128 MiB per-isolate limit.

For manual testing, start `node_modules/.bin/wrangler dev --local --config wrangler.step0.jsonc`. Routes live under `/v1/step0/streams/{streamId}/`.

- `GET projection` returns redacted text and markers. Only `?scope=graph:read-secret` with a valid `X-Step0-Owner-Token` returns intact text. Use its revision when promoting.
- Owner requests to `POST promote` take `{baseRevision, spanId, startUtf16, endUtf16, isSecret?, label?}`. Offsets are half-open. A stale selection returns 409. Resolve the selection again against the latest text.
- Owner requests to `POST bench` replace a range with `{startUtf16, endUtf16, text}`. `GET bench` reports revision and snapshot size. `POST reload` restores the accepted snapshot from DO storage. A pending SQL projection retries via a DO alarm.
- `GET ws` upgrades with the owner header or browser protocols `['step0', 'step0-owner.' + token]`. Set `binaryType = 'arraybuffer'`. Import the first binary snapshot and subsequent binary updates. Send only locally generated updates. The server echoes accepted updates to every editor, including the sender.

From the repository root, run `npm run check:text-stream` and `npm run test:text-stream`. Set `STEP0_POSTGRES_URL` to the disposable database URL to include the SQL rebuild test.

For the browser spike, run the local Worker above and `npm --workspace web run dev` from the repository root in another terminal. Open `http://127.0.0.1:5173/?step0=1`. Use `&stream=another-id` for a fresh stream. The shell also accepts `VITE_STEP0_ENABLED=true` and `VITE_STEP0_ORIGIN` (default `http://127.0.0.1:8787`). Each mounted view owns a separate connection and undo history. Reloading discards local history.

Run `npm run test:e2e` with disposable Postgres running. The tests start their own local servers and create random streams. Both the browser harness and HTTP benchmark honor `STEP0_POSTGRES_URL` as a local Hyperdrive override. With a database, projection reads come from Postgres and reload rebuilds the derived rows from the SQL snapshot after restoring DO storage.

The HTTP benchmark subtracts a hello-world workerd peak and samples Linux CPU ticks around the 100 cycles. The difference includes drivers and DO overhead. Both modes repeat the Node workload to check whether WASM pages stabilize after disposal. A stable buffer size alone cannot rule out leaks.

## Android journal bridge

The default writer for `primary-journal` is `RELEASE_SYNC`. Apply D1 migration 0013 before deploying the bridge. An empty `android_route` table keeps both the installed phone and the legacy note tools on D1, including when Hyperdrive and the text Durable Objects are absent. Keep the release flags, OAuth KV, origin, owner credentials and journal ID unchanged. The route is shared by staging, MCP, owner approvals and grant management. It is independent of the graph UI flag.

### Rehearse and switch on copies

Use an isolated copy of the activated D1 journal and a migrated Postgres 16 tenant belonging to the same owner. Keep the Drive recovery generations and the original D1 copy. The functions in [android-cutover.ts](src/android-cutover.ts) are administrative helpers for a trusted environment with both bindings. They have no public HTTP route. Use a dedicated Postgres client and pass `{tenantId, journal}` as `key`.

1. Deploy the guarded Worker everywhere before fencing. Older deployments can bypass the guard. With the core Postgres module, call `readAndroidD1(d1, key.journal)` and `importAndroidJournal(db, key, source, options)`. Use `expectedDigest` for a previously verified export and `drive: {manifest, sha256, objects}` for a v1 or v2 backup copy. Supply the original manifest JSON string, its trusted SHA-256 digest and a map from Drive IDs to UTF-8 file contents. Verification restores text notes, replays edit chunks and compares them with the accepted phone migration payloads. Use a matching generation before later Web or agent edits. Audio and private drafts are outside this comparison. No phone files are changed. Keep exports private because they contain text, installation hashes and authorization data.
2. Repeat the import with the same export to resume a checkpoint, or with a fresh export to catch later writes. Only accepted revisions become Entities. Prepared and cancelled sessions stay private. Check `verifyAndroidImportParity(db, key, source)` and require `ready`. The current reader materializes one consistent D1 batch in memory. Check journal size, D1 batch limits and Worker memory on the copy before rollout.
3. Configure `GRAPH_DB` and the graph text bindings. Run `cutoverAndroid(db, d1, key)` once the initial import is verified. This fences D1 transactions, drains the final delta and rechecks parity before publishing Postgres authority. A mismatch leaves the journal fenced. Check an old cursor, a receipt retry and an existing approved query. OAuth tokens and scopes stay with the existing provider. Query and write scopes never grant access to secrets.
4. For an infrastructure rollback call `reconcileAndroidRollback(db, d1, key)`. It fences Postgres, checks the recovery copy, restores new operations, original acceptance times, batches, grants, revocations and frozen executions, and verifies the restored feed and cursors before routing to D1. A changed recovery copy, stale projection or protection that D1 cannot enforce blocks rollback. A missing binding never selects the recovery copy. Keep D1 available for route checks after cutover. Archived secret Entities also block rollback. Graph reads exclude the imported notes until publication completes and sync clients refresh their snapshots when graph access changes.
5. Both databases record the transition generation. A pending publication blocks the next transition and a delayed publication cannot clear a newer fence. After interruption retry the same transition. To explicitly abandon a failed fence or repair a lost publication response, use `resumeAndroidAuthority(db, d1, key)`. It can only restore the last committed authority. Never manually reset the route or redeploy a D1-only Worker over Postgres writes.

The phone's **Return to local** action is separate. It closes the active journal, withdraws graph access and retains authenticated finish and reconciliation receipts. A restricted whole-note edit of a protected stream returns a conflict. A stale or damaged projection closes access until repaired. When historical text cannot be aligned with current secret markers, the bridge withholds the historical body.

### Installed Android pull limitations

Ordinary pull skips remote deletions, migration payloads and changes missing text or provenance. A remote archive leaves the phone copy in place. A pulled edit that changes the text clears local `format_json`. Verified MCP attribution and a stable Web identity accompany remote plain-text edits. The phone still owns its offline journal and Drive v1/v2 restore.

## Phase 1 release evidence

Use the [PR workflow](../.github/workflows/ci.yml) on the final head. Shared contract changes run Vitest, the complete Worker suite including the Android bridge, and the browser suite. The Phase 1 branch also checks the `app/` diff. Keep phone signing and package checks in [phone preview](../.github/workflows/phone-preview.yml).

The following checks follow the acceptance criteria in [#109](https://github.com/2coolchampion/activity-logger/issues/109) in order. A test link identifies coverage. Record the result for the tested SHA separately.

| # | Gate | Verification |
| --- | --- | --- |
| 1 | Discovery, caching, schemas, scoped resources and retired paths | [Mixed MCP connection](test/phase1-compatibility.test.mjs), [release routing](test/release-rehearsal.test.mjs), [scoped graph](test/v2-graph-actions.test.mjs) |
| 2 | Transport parity, durable retries, identity, grants and conflicts | [UI, CLI, HTTP and MCP](test/v2-entity-actions.test.mjs), [schema rollback](test/v2-graph-actions.test.mjs), [grant deadlines](test/synced-query.test.mjs), [create](test/agent-note-creation.test.mjs), [edit](test/agent-note-editing.test.mjs) |
| 3 | Restricted bytes, permission downgrade and projection failures | [Read actions and resources](test/phase1-compatibility.test.mjs), [binary access and repair](test/v2-text-streams.test.mjs), [presence](test/v2-presence.test.mjs), [frozen executions](test/android-journal-adapter.test.mjs), [reconnect](../web/e2e/t5-text-secret.spec.ts) |
| 4 | Hydration, ordered commits, restart, current Views and ephemeral focus | [Postgres ordering](../packages/core/test/sync-postgres.test.ts), [sync](test/v2-sync.test.mjs), [Views](test/v2-views.test.mjs), [expiry](../packages/core/test/presence.test.ts), [focus](../web/e2e/t12-presence.spec.ts) |
| 5 | Offline interaction, preview isolation, layout and Peek restoration | [Layout](../packages/core/test/layout.test.ts), [Canvas](../web/e2e/t8-spatial-canvas.spec.ts), [Containers](../web/e2e/t9-t10-hybrid-containers.spec.ts), [preview](../web/e2e/t11-view-preview.spec.ts), [Mini-Apps and Candy](../web/e2e/t13-t14-miniapps-candy.spec.ts), [journey](../web/e2e/t15-phase1-journey.spec.ts) |
| 6 | Stateful generation and bounded reachability | All three protocol suites below |
| 7 | Safety, recovery and progress | Protocol suites below, [outbox](../web/test/sync-replica.test.ts), [racing sessions](../web/e2e/t4-graph-sync.spec.ts), [text reconciliation](../packages/core/test/text-streams-postgres.test.ts), [retirement](../packages/core/test/t9-t10-containers-postgres.test.ts) |
| 8 | Worker checks and explicit Vitest and browser jobs | [CI](../.github/workflows/ci.yml), [type generation](scripts/worker-types.mjs), [D1 baseline](test/d1-sql-contract.test.mjs), [adapter SQL rebuild](../packages/text-stream/test/text-stream.test.ts) |
| 9 | Consumer checks, frozen Android tree and migration continuity | [CI](../.github/workflows/ci.yml), [staging](test/release-staging.test.mjs), [lifecycle](test/release-sync-lifecycle.test.mjs), [bridge](test/android-journal-adapter.test.mjs), [review workflow](../docs/development/agent-workflow.md) |
| 10 | Model failures replayed at the Worker boundary | Public Worker traces below |
| 11 | Milestone attachments and deployment prerequisites | [Evidence guard](test/step0-evidence.test.mjs), release checklist below and [Blocked Live Checks](#blocked-live-checks) |

| Protocol | Seed, runs, command limit, search depth | Representative Worker replay |
| --- | --- | --- |
| [Sync](../packages/core/test/sync-protocol.model.test.ts) | 98003, 200, 60, BFS 9 | [Race two writes, restart, compact, retry and pull from a stale cursor](test/v2-sync.test.mjs) |
| [Text](../packages/core/test/text-stream-protocol.model.test.ts) | 99003, 250, 60, BFS 8 | [Interrupt projection, repair, lose delivery after commit and retry promotion](test/v2-text-streams.test.mjs) |
| [Deletion](../packages/core/test/deletion-impact.model.test.ts) | 103104, 100, 30, DFS 5 | [Inspect, add a backlink, reject stale confirmation, inspect again and retry retirement](test/v2-containers.test.mjs) |

For a failure, retain the fast-check seed, replay path and shrunk commands or the bounded search trace. Replay the minimal sequence through the corresponding public Worker test. Include only synthetic values.

Before closing [Phase 1](https://github.com/2coolchampion/activity-logger/issues/93), attach the following to the milestone and PR.

- Link the tested SHA and CI runs, including Android, and record focused Spec/Risk review for authorization, sync and storage. Respect `needs-owner-review` and `rollout-gate`. Keep Wayfinder #83 open.
- Link the [adapter decision and previous local measurements](../docs/adr/0017-text-stream-engine.md), [Step 0 browser matrix](../web/e2e/step0.spec.ts) and [journey](../web/e2e/t15-phase1-journey.spec.ts). Record owner typing feedback separately as pending until observed. Include warm keyboard-to-render, ranking, layout and search timings from [Canvas output](../web/e2e/t8-spatial-canvas.spec.ts) with browser and environment.
- Report sanitized checkpoint, replay and parity results from [copy import](../packages/core/test/android-import.test.ts), [post-write rollback](test/android-journal-adapter.test.mjs) and [compatibility](test/phase1-compatibility.test.mjs). Compare cursors, receipts, approved reads, attribution and recovery outcomes. Omit journal contents, private identifiers and credentials.

## Blocked Live Checks

These follow-ups can remain open during local verification. Local results do not establish production readiness.

- Provision and verify Neon in AWS Frankfurt (`eu-central-1`) with the direct endpoint for migrations.
- Bind `GRAPH_DB` through Hyperdrive, verify placement `aws:eu-central-1` and bypass query caching for permission, sync, View and write-adjacent reads.
- Measure the deployed Worker and Durable Objects under edits and reloads, including cold start, WASM initialization, CPU and peak memory against the live Cloudflare 128 MiB isolate ceiling. Local process RSS cannot prove this limit.
- Keep production D1 → Postgres cutover blocked until the owner signs off on a separate `rollout-gate` after reviewing copy rehearsal, rollback comparisons and recovery evidence.

## Phase 2 private library

Leave `PHASE2_ENABLED` and `PHASE2_AI_ENABLED` at `false` for Phase 1. The graph binding and `GRAPH_ACTIONS_ENABLED=true` remain prerequisites. The deployment example names optional service bindings. Omit them from a Phase 1 deployment if unavailable. Keep the existing OAuth KV, Durable Object classes, release D1 bindings, journal and Android authority unchanged.

### Disposable setup

1. Use a synthetic tenant and a disposable copy of the Phase 1 database on PostgreSQL 16 with pgvector available in `public`. Run the shared core migrations on that copy. Keep Hyperdrive query caching off. The graph test harness uses a fresh schema and login. Never point it at production.
2. Bind a private R2 bucket as `MEDIA`, with no public access, public custom domain or CDN. Set `R2_ACCOUNT_ID` and `R2_BUCKET_NAME` to match the S3 endpoint and binding. Supply bucket-scoped `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` through Worker secrets. Allow browser PUT only from the exact Canvas origin with `Content-Type` and `If-None-Match` in bucket CORS. Set a one-day expiry rule on **only** `staging/`. Each stage request also sweeps up to 32 expired keys with a one-minute grace period.
3. Bind Cloudflare Images as `IMAGES` for image validation and derivatives. Set `PHASE2_ENABLED=true` only on the configured disposable Worker. Local Wrangler binds local R2. The integration test injects Images and Workers AI doubles in [a test-only entry](test/phase2-fixture-worker.mjs). Never expose that entry outside the test process.
4. Authenticate afresh. Owner login accepts independent booleans `allow_media`, `allow_providers` and `allow_candy_admin`, each false by default. OAuth lists `media:write` when enabled and requires its own upload checkbox. It also offers independent external processing and Candy administration checkboxes for eligible clients. Staging requires upload permission, finalizing also requires `graph:write`, and retrieval requires `graph:read`. Only explicitly authorized administrators with graph read and write can configure, propose or roll back Candy. The single `/mcp` and HTTP actions use the same filtered registry.
5. Keep payload logging and tracing off, including request and response bodies, signed query strings, model inputs and identifiers. Use synthetic fixtures for [provider contracts](test/phase2-providers.test.mjs) and [Wrangler/Miniflare R2, OAuth, DO and Postgres integration](test/phase2-actions.test.mjs). Run `node --test test/phase2-providers.test.mjs` for the in-memory checks. The integration test requires loopback and the disposable database. It substitutes local PUT transport for the live S3 endpoint.

### Media and retries

Stage a SHA-256 hex digest, size and MIME with `media_stage`. PUT the unchanged Blob using the returned headers before expiry (at most five minutes). The browser supplies the signed length. A repeated conditional PUT may return 412. Retry `media_finalize` with its original operation ID and upload ID after a lost response. Stage again with a fresh operation ID after expiration. Images are limited to 20,000,000 bytes by the Images binding. Audio uploads can reach 32 MiB. Verification streams the staged bytes, checks the type and digest even for duplicates, then pins the staged version and publishes with a conditional checksum-protected write. Supported uploads are JPEG, PNG, WebP, AVIF and audio-only M4A with standard 32-bit boxes. Still JPEG XL (`image/jxl`) also requires a valid still header, matching Images metadata and successful WebP decode. Animated JXL is rejected. If the deployment cannot decode JXL, stage a supported still format instead. Rasters are capped at 40 megapixels. Whisper accepts at most 8 MiB. Larger recordings remain playable.

Only `media_read` returns a relative Worker path. A GET verifies the attachment before reading and again before releasing bytes, including cached variants and sandboxed SVG. Originals and derivatives are shared within a tenant by digest. Never remove them as part of attachment deletion or staging cleanup. Use the offline procedure below for expired publications left by interrupted or conflicting finalization.

### Reconcile abandoned uploads

Run during a maintenance window against the matching authoritative database and dedicated bucket. Follow shutdown below, drain **all** writers and background work, and keep the marker in place through completion. Verify backups and any other retained copies have independent media before applying. Skip deletion if another database or backup depends on the bucket.

From `agent-access/` with both workspaces installed, supply the direct `DATABASE_URL` with the correct schema, `R2_ACCOUNT_ID`, `R2_BUCKET_NAME` and bucket-scoped `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` through the environment. Run `node src/phase2-maintenance.mjs` for counts only. After reviewing the count, run `node src/phase2-maintenance.mjs --apply` and repeat the dry run before resuming. On interruption keep writers stopped and repeat the check. The command takes shared table locks in batches of 32, checks `control/disabled` before deletion and never changes upload receipts.

Only the original created by a matching upload is eligible. Every stage for its tenant and digest must be unattached and expired for over a day. Historical source versions, inactive documents and Candy references all protect the blob. The conditional PUT records the creating upload in private metadata. Older unmarked objects, generated assets without an upload marker and derivatives are outside this sweep. Never set a lifecycle rule on `original/` or `variant/`.

### External processing gates

Bind Workers AI as `AI` only after validating the selected models. External dispatch requires both `PHASE2_AI_ENABLED=true` and a connection-specific owner grant. R2 stores grants under `consent/<tenant>/<connection>/providers` and `consent/<tenant>/<connection>/admin`. Remove the corresponding object to revoke either permission independently. Revoke the graph connection to stop all access. Jobs run in `waitUntil` on a separate Postgres connection after commit. After media preparation the Worker rechecks the live connection, graph permissions, source, job and provider grant immediately before dispatch. Core checks again before commit. Revocation cannot recall data already dispatched.

Check `source_get` or `source_list` after an interruption. Pending or running enrichment older than five minutes appears failed. Replaying the original operation on the same authorized connection can reclaim an abandoned running enrichment after five minutes. For a fresh attempt, use `enrichment_retry` with a new operation ID and the latest `base_revision`, even while pending. This supersedes earlier attempts. Include the current `text_revision` for projection backfill. Manual Candy locks survive reindexing. Unchanged sources retain permitted vectors during refresh and on failure. Paid generation and canaries are never automatically reclaimed. Check the Playbook and budget before starting another request, since uncertain spend remains reserved.

- Whisper uses `@cf/openai/whisper-large-v3-turbo`. Image facets and turn extraction use `@cf/meta/llama-3.2-11b-vision-instruct`. Visual requests receive a WebP up to 512 pixels and 512 KiB. Voice embeddings use transcript text.
- Leave `PHASE2_RECALL` unset for lexical search. Supply measured JSON only after an independent labeled live evaluation. Required keys are `model`, `version`, `dimensions`, `k` (5), and `hr`, `en`, `code`, `visual`, each containing numeric `recall` and `lexical` fractions. Every group must reach 0.8 and match or beat lexical recall. The active space is either `@cf/google/embeddinggemma-2` (512) or explicitly selected text fallback `@cf/baai/bge-m3` (1024). Change version on model changes and reindex. A provider outage leaves lexical retrieval available.
- Supply `GEMINI_API_KEY` as a secret and `GEMINI_PRICES` as a JSON map from reviewed model IDs to positive integer fixed per-image costs in the graph budget's micro-units. Omit models without a verified fixed tariff. The target is `gemini-nano-banana-3` via GenAI v1beta. One SDK attempt must return HTTP 200 and exactly one still 8-bit RGBA PNG up to 1024 × 1024. The technical quality score is the minimum of 1, each dimension divided by 256, and five times the smaller fraction of fully transparent or fully opaque pixels. The WebP must signal alpha. This score cannot assess artistic quality. Check recognizability, alpha, 10–30 KB target, latency, actual billing and API compatibility separately before enabling. Roll back a promoted model using `candy_rollback` and the current Playbook revision.

### Shutdown and recovery

Create the private `control/disabled` object in `MEDIA` first to block new Phase 2 requests and invalidate in-flight provider consent checks across Worker versions. Then set both Phase 2 flags to `false`. Keep the marker in place while old requests drain. Already dispatched calls may still be billed. Unexpired signed PUTs can only stage data. They cannot publish or read originals. Verify Phase 1 discovery, approved D1 reads and staging on fixtures. Preserve the database, R2 originals, prior backups and connection policies. To resume, review grants and active model policy, restore the flags on a verified version, then remove the marker. Reconnect clients to synchronize permissions. Disconnected clients can retain last-authorized data until reconnect, session expiry, account change or logout.

Local doubles cannot establish live provider availability, recall, pricing, R2 CORS and signature behavior, or edge memory limits. Keep live rollout gated on those checks.

## Phase 3 Playbooks, skills and Canvas capture

`PHASE3_ENABLED` defaults to `"false"`. Apply the matching core migrations to the disposable database and keep Hyperdrive query caching off. Enable graph actions, Phase 2 and Phase 3 together with private `MEDIA`. Capture additionally needs `UI_PRESENCE`. Use `GET /v2/actions` or list tools on the existing `/mcp` connection to check the actual grant. HTTP uses `POST /v2/actions/<name>` with the same JSON inputs as MCP.

- With `graph:read`, call `read_skill` with `{"skill_id":"11111111-1111-4111-8111-111111111111","scope":"global"}`. The result contains the compiled document, inert resources, manifest, version and digest. Scope defaults to global. The web client uses discovery of this action to check Phase 3 availability.
- Grant execution separately for a new connection with `graph:read` and `graph:write`. Select the Playbook checkbox during OAuth approval, or supply `allow_playbooks: true` on owner login. Both default off. The grant is a private R2 marker at `consent/<tenant>/<connection>/playbooks`. Remove it to withdraw execution access. Graph edits cannot create the marker. Provider, Candy administration, media and schema grants remain independent.
- Use `playbook_define` with additional `schema:write`. Inspect `playbook_preview` and pin its revision and source revision for `sensor_refresh` and `playbook_deploy`. Keep operation IDs and payloads unchanged on retries. Inspect `playbook_history` before retrying uncertain effects. Phase 3 Candy generation and proposals also require media, provider and Candy administrator consent. Candy history requires administration.
- The directory Deployer calls `authorize_skill_deployment` with the skill input plus `"destination":"harness"`. The execution grant covers that configured harness only. Compare the digest and source revision with the preview and reauthorize the lineage before inspecting or recovering previous files. The Worker never executes resources. Active Streamer Mode blocks execution.

### Capture the current Canvas

With `ui:context` and `graph:read`, explicitly invoke `capture_canvas` with `{}` within 30 seconds of a foreground heartbeat. The response contains `mime_type` (`image/png`), `width` (640), `height` (360) and `data_base64`. Ordinary focus and presence calls never capture. After requesting focus, wait for a fresh heartbeat. Streamer Mode refuses capture even for an unlocked owner and a privileged agent.

The server lays out anonymous cards in the current mode with the shared Canvas engine at a fixed viewport. Green headers mark focus and blue headers mark other visible cards. The browser-local demo supplies owner-attested public slots only. Graph slots require the intersection of the caller and active tab policies, including the source dependency mask. The raster omits labels, text, overlays, selections and all media. No desktop frame, markup, image URLs or client pixels are accepted. The Worker discards transient frames and returns private, uncached responses. Keep response logging off.

### Pause and verify

Create `control/phase3-disabled` in private `MEDIA` to stop Phase 3 across active Worker versions. The broader `control/disabled` pauses both phases. Disable the flag and keep the marker through rollout and draining. Reconcile dispatched effects, reserved spend and harness recovery versions before resuming. Keep audit history, originals and recovery directories. Disconnected clients learn of shutdown at the next online policy check.

Run `node --test test/canvas-capture.test.mjs` for raster, permission and shutdown checks. The disposable [Worker integration journey](test/phase3-actions.test.mjs) exercises HTTP, OAuth, MCP, Postgres, R2 and UI presence, including a simulated privacy change between reads. Production capture, installed-phone sync, live OAuth, real harness delivery, provider costs and offline retrieval quality remain separate rollout checks.
