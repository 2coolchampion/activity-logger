# Activity Logger agent access

The phone owns the journal and handles Drive backup and restore. When the owner
activates cloud sync, Cloudflare D1 stores accepted synced text and Workers KV
stores OAuth grants. Selected-copy sharing and its `notes:read` credentials
are retired. The Worker returns HTTP 404 on the former sharing routes.

## Connect an agent

The MCP endpoint is `https://activity-logger-agent-access.franvidicek.workers.dev/mcp`.
Start a new sign-in with the owner access code in Activity Logger's browser
consent page. Request `notes:synced-query offline_access` for approved reads.
Request `notes:synced-write` to grant the agent permission to create and edit
notes. A connection can receive both scopes. Access tokens last 15 minutes.
Rotating the owner access code invalidates access under existing grants.

OpenCode V2 has been tested with the live Worker through its web interface. To add the MCP to all projects on your OpenCode server, run `opencode mcp add activity-logger --global --url <MCP URL>` on the host. Use `/mcps` or `opencode mcp auth activity-logger` to sign in. For `opencode serve`, use `--server <OpenCode server URL>` on commands that check or authenticate the running server so they target the instance your browser uses. [OpenCode MCP setup](https://opencode.ai/docs/mcp-servers/)

After consent, your browser opens the callback. If it lands on a loopback URL the browser cannot reach, paste the full URL from the address bar into OpenCode's sign-in dialog. If Activity Logger says the request could not be verified, start a fresh sign-in in OpenCode. An approval can be used once. Mobile clients paired to an OpenCode server use that server's MCP connection. [OpenCode remote OAuth flow](https://opencode.ai/docs/mcp-servers/#browser-on-another-machine)

- `request_synced_notes` requests approval for a date range. When authorized, use the execution ID with `list_synced_notes` and `get_synced_notes`. Connections with both scopes receive note IDs and revisions on list and detail responses.
- `create_synced_note` creates text attributed to the connection. `edit_synced_note` updates an existing note when its accepted revision matches the supplied base revision. Retry either write with the same operation ID.

Each tool advertises an output schema and returns successful results as both
structured content and equivalent JSON text for text-only clients.

## Test locally

From `agent-access/`, use Node.js 22 or later.

```sh
npm ci
npm run check
npm test
```

The suite starts disposable local Workers and databases. It covers OAuth
discovery, PKCE, consent, refresh, revocation, and synced MCP responses on both
supported protocol versions. See the [first-phone rehearsal](#private-first-phone-staging-rehearsal)
for private staging and activation checks.

### Verify replacement phone enrollment

The private staging Worker serves `/v1/replacement` for an activated fixture.
The replacement starts a request, signs in with the owner access code in the
browser, and returns to Android to review and confirm the journal. Confirmation
issues a single-use approval for that installation and journal, valid for up to
five minutes. The resulting installation credential authorizes the snapshot,
change feed, and ordered writes. The snapshot digest covers the exact payload
and its feed checkpoint. The old phone stays enrolled until an explicit access
change. Rolling the fixture back closes both pending and enrolled access.
Staging clients that send `X-Migration-Conflict-Receipts: 1` receive a
`conflictRevision` receipt for a stale live batch. They can preserve the
conflicting text locally and continue sending later batches.

From `agent-access/`, run `node --test test/replacement-enrollment.test.mjs`.
The tests activate synthetic text in disposable D1, exercise browser sign-in,
reject canceled, expired, wrong-installation, and replayed approvals, and
verify shared revisions, old-phone access, and rollback.

In the setup screen or joined journal, **Manage synced phones** opens the owner-only
browser page at `/v1/replacement/devices`. Sign in with the fixture owner access
code, select the original or another enrolled phone, and confirm the removal.
You can open the same page directly when a phone is lost. After removal, that
phone's credential cannot read or write the journal. Removal leaves its saved
notes on the phone and keeps accepted operations, including their history, in D1.
The original phone's credential uses its own staged journal snapshot and feed.
The separate fixture observer keys remain available to verify the accepted result.

Run `node --test test/android-device-removal-probe.mjs` with `ANDROID_SERIAL`
on the disposable emulator and `FIXTURE_UNSUPPORTED_APK` pointing to the older
debug APK built with `-PfixtureSyncUpgradeFrom`. The probe opens both Android
journal fixtures in their separate stores, follows the real owner browser forms,
and checks removal before and after the replacement joins. It updates the original
phone in place, verifies local and offline saves, and checks cloud access with both
phone credentials. The Worker enrollment tests also verify removal during a
pending renewal, snapshot, and staging cleanup.

## Maintain the deployed Worker

1. Sign in to the owner's Cloudflare account with `npx wrangler login`. Look up the existing Worker `activity-logger-agent-access`, the dedicated D1 database for `RELEASE_SYNC`, and KV namespace `activity-logger-agent-access-oauth-kv`. Use `npx wrangler d1 list` and `npx wrangler kv namespace list` or the dashboard for the IDs.
2. Copy `wrangler.deploy.example.jsonc` to the ignored `wrangler.deploy.json`. Set the Cloudflare `account_id`, the dedicated D1 `database_id` under `RELEASE_SYNC` (with `"migrations_dir": "fixture-migrations"`), and the KV `id` under `OAUTH_KV`. Set `PUBLIC_ORIGIN` to `https://activity-logger-agent-access.franvidicek.workers.dev` without a trailing slash (matching `PRODUCTION_ORIGIN` in [NoteSharing.kt](../app/src/main/java/io/github/twocoolchampion/activitylogger/NoteSharing.kt)), `RELEASE_SYNC_READS` to `"true"`, `RELEASE_SYNC_STAGING` to `"true"`, and `RELEASE_SYNC_JOURNAL` to the production journal identifier (for example `"primary-journal"`).
3. Apply remote D1 migrations for `RELEASE_SYNC`, provision the initial inactive journal manifest row in `RELEASE_SYNC`, and deploy:

```sh
npx wrangler d1 migrations apply RELEASE_SYNC --remote --config wrangler.deploy.json
npx wrangler d1 execute RELEASE_SYNC --remote --config wrangler.deploy.json \
  --command "INSERT OR IGNORE INTO synced_fixture_journals (journal, active) VALUES ('primary-journal', 0)"
npx wrangler deploy --config wrangler.deploy.json
```

The existing Worker keeps `OWNER_ACCESS_CODE` in its secrets. Verify `/health` and the workflow before activating the phone's cloud sync from **Menu → Cloud sync**.

For a separate environment, create its own D1 database and KV namespace and use that environment's HTTPS origin. Set `OWNER_ACCESS_CODE` as a Worker secret using a new 64-character lowercase hex code. Dynamic client registration is off by default. Set `ENABLE_DCR` to `true` only for an environment that needs it. Keep fixture imports in the disposable environment.

## Run the synthetic sync proof

The fixture Worker uses a separate entry point and D1 binding in `wrangler.fixture.jsonc`. It accepts only the four synthetic walk texts and requires distinct credentials for Android and the second client. Its `/v1/fixture` routes are separate from shared copies and MCP.

### Automated Android restart and recovery

Use a disposable emulator with an empty fixture, Node.js 22 or later, `openssl`, and the Android tools in the development handbook. From the repository root, set `ANDROID_SERIAL` to that emulator and run the connected checks. Then run the staged proof from `agent-access/`.

```sh
export ANDROID_SERIAL=emulator-5554
./gradlew :app:assembleDebug -PfixtureSyncUpgradeFrom
export FIXTURE_UNSUPPORTED_APK="$(mktemp -d)/activity-logger-sync-v1.apk"
cp app/build/outputs/apk/debug/app-debug.apk "$FIXTURE_UNSUPPORTED_APK"
./gradlew :app:connectedDebugAndroidTest
cd agent-access
npm ci
node --test test/android-fixture-probe.mjs
```

The staged proof starts a new local Worker and disposable D1, puts an HTTPS relay in front of it with a generated certificate, and uses `adb reverse`. The probe starts fresh Android processes, opens the regular text editor in the fixture, checks the pending state while its transport is disconnected, and checks both recovery clipboard actions. The second client reads through the API and checks the feed before Android retries. The deletion phases then start with the same accepted revision on both clients. They check the ordered tombstone, pending and conflict text across compaction and snapshot catch-up, a lost deleted reply and its replay, copying the stale text after a new process starts, and saving it under a new ID. `npm test` also exercises a relay socket drop after commit, same-ID payload mismatches, repeated feed pages, and attempts to reuse a retired ID from the old synthetic backup manifest.

### Provision a private HTTPS fixture for phone review

In the owner-approved Cloudflare account, create a **dedicated** Worker and a fresh D1 database for the deletion preview. Its separate HTTPS origin lets the earlier #13 preview keep using its existing fixture. A v1 D1 whose accepted history includes two distinct IDs that differ only by UUID letter case has ambiguous history. The v2 migration rejects that history and rolls back, so both original v1 notes remain available on their existing fixture. Copy `wrangler.fixture.jsonc` to `wrangler.fixture.deploy.json` and fill in the isolated Worker name and D1 database name and ID under `SYNC`. Use a Workers HTTPS hostname for this fixture. Use two independent random 64-character lowercase hex keys from private storage. Put them into the fixture Worker's secret store as `FIXTURE_KEY_A` and `FIXTURE_KEY_B`. Keep the Android key and second-client key in separate client contexts.

With the fixture config selected, apply its migrations and deploy it. Provision the secrets with `wrangler secret put` against that same config. An unauthenticated `GET /v1/fixture` must return HTTP 401 before phone review.

```sh
npx wrangler d1 migrations apply SYNC --remote --config wrangler.fixture.deploy.json
npx wrangler deploy --config wrangler.fixture.deploy.json
npx wrangler secret put FIXTURE_KEY_A --config wrangler.fixture.deploy.json
npx wrangler secret put FIXTURE_KEY_B --config wrangler.fixture.deploy.json
```

### Read or edit from the second client

Set `FIXTURE_ORIGIN` and `FIXTURE_KEY_B` from private storage in the second client's environment. From `agent-access/`, use the first feed page to find the note ID. Each page contains at most one accepted change. Pass its `cursor` to the next `feed` command, and repeat the same cursor to observe the same page.

```sh
node fixtures/sync-client.mjs feed
node fixtures/sync-client.mjs read "$note_id"
node fixtures/sync-client.mjs feed "$cursor"
```

To prepare an independent offline edit, save the accepted revision and disconnect the second client. Prepare the replacement from that local copy. Reconnect B and send the same saved operation file if the reply is lost. Set `note_id` to the ID from the first feed page.

```sh
node fixtures/sync-client.mjs read "$note_id" > accepted.json
node fixtures/sync-client.mjs edit 'Walked 15 minutes.' < accepted.json > operation.json
node fixtures/sync-client.mjs send < operation.json
```

### Delete from the second client and recover an Android edit

Open **Menu → Synthetic sync → Configure fixture Worker** (or **Connect fixture Worker** on first use). Enter the deletion fixture origin and its Android key. Switching origins opens a separate synthetic store. Returning to the original origin with its key reopens its saved fixture state.

Sync a walk note before pausing automatic sync. On the phone, change it to another of the allowed walk texts in the regular editor. Save the edit while sync is paused. From the second client, capture and delete that same accepted revision.

```sh
node fixtures/sync-client.mjs read "$note_id" > accepted.json
node fixtures/sync-client.mjs delete < accepted.json > deletion.json
node fixtures/sync-client.mjs send < deletion.json
```

Resume sync on Android. The original disappears. Open **Recover deleted edits**, check the complete offline text and tap **Copy offline edit**. To create a separate note, tap **Save as new note** and **Done**. You can compare the new ID with the original using Client B's feed or snapshot. For a retry check, tap **Drop next reply** before resuming; once **Retry saved write** appears, restart the app and use that action.

The fixture's Client B can run `node fixtures/sync-client.mjs compact` to trim its feed to the latest checkpoint. A client with an older retained cursor gets HTTP 410 (`resync_required`). `node fixtures/sync-client.mjs snapshot` returns the accepted notes, retired identities and checkpoint. Resume with `feed CHECKPOINT`. Compact only while running a disposable fixture proof, since it forces other stale fixture readers to refresh.

## Rehearse release routing with synthetic notes

From `agent-access/`, run `node --test test/release-rehearsal.test.mjs` after
installing dependencies. The test runs the release entry point on loopback
with disposable journal D1 and OAuth KV. It checks approval, pagination, note
detail, journal isolation, and rejection of historical selected-copy tokens
and routes.

`wrangler.release-rehearsal.jsonc` enables synced access for its synthetic journal.
Synced access requires its flag, binding, configured journal manifest, and
schema. The release entry point keeps fixture routes closed. The routing test
seeds accepted synthetic revisions. The [first-phone rehearsal](#private-first-phone-staging-rehearsal)
uses explicitly enabled loopback staging and activation routes.

## Test approved synced-text reads

Use the separate local query fixture and a new persistence directory. The fixture
uses synthetic accepted revisions. Generate a local owner code and two fixture keys for the environment
file. OpenCode v2.4.4 can use local dynamic registration with a loopback redirect.

```sh
fixture_dir="$(mktemp -d)"
(
  umask 077
  for name in OWNER_ACCESS_CODE FIXTURE_KEY_A FIXTURE_KEY_B; do
    printf '%s=%s\n' "$name" "$(openssl rand -hex 32)"
  done > "$fixture_dir/credentials"
)
npx wrangler d1 migrations apply SYNC --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc
npx wrangler d1 execute SYNC --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc --file fixtures/synced-query.sql
npx wrangler dev --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc \
  --env-file "$fixture_dir/credentials" --port 8787 --var ENABLE_DCR:true
```

OpenCode settings for an isolated project:

```json
{
  "mcp": {
    "servers": {
      "activity-logger-fixture": {
        "type": "remote",
        "url": "http://127.0.0.1:8787/mcp",
        "oauth": {
          "scope": "notes:synced-query offline_access",
          "redirect_uri": "http://127.0.0.1:19876/callback"
        }
      }
    }
  }
}
```

Run `opencode mcp auth activity-logger-fixture` and use the local owner code in
the browser. Ask OpenCode to request synced notes created from November 30
through December 2, 2026 in Europe/Zagreb. Open the `approval_url` from the tool
result and enter the owner code to review the connection, dataset, date field
and bounds. Select **Approve once**, **Deny**, or **Grant 30 days**. The browser
confirms the decision. The agent can then call `list_synced_notes` with that
`execution_id`.

- With two local date inputs, both displayed dates are inclusive. With two RFC
  3339 inputs, the lower instant is inclusive and the upper instant is exclusive.
  The selected time zone determines the local date shown in results.
- The owner has 10 minutes to decide, and the agent has 10 minutes after approval
  to start the query. A started execution lasts 15 minutes. Its first call
  freezes the ordered accepted revisions. Call again with the same
  `execution_id` and optional `cursor` to retry a lost response. Pages skip notes
  that have since been withdrawn or deleted through the fixture API. Previously
  returned cursors still work, and references to deleted notes stop resolving.
- `get_synced_notes` reads up to ten complete texts by `refs` in the same execution.
  On list and detail calls, `include_metadata` adds exact timestamps and capture
  zone. An edit leaves the selected revision intact for existing approved runs.
- The synthetic seed starts with bike and lunch at the same instant, plus
  UTC and Europe/Zagreb boundary cases and private staged text.
- To sync a third note between pages, send a fixture operation with
  `journalId: "synthetic-walk"`, a fresh operation UUID, note ID
  `10000000-0000-4000-8000-000000000023`, `baseRevision: null`,
  `text: "Walked 5 minutes."`, and `occurredAt: "2026-12-02T10:00:00Z"`.
  Send it to `POST /v1/fixture/operations` with a fixture key.
  `fixtures/synced-query-delete-lunch.sql` simulates withdrawing lunch from
  current visibility while keeping its fixture history for the isolation test.

### Verify the 30-day grant

Choose **Grant 30 days** from a pending query. Open **Manage synced-text access**
and authenticate with the fixture owner code to see the connection name, scope,
and exact expiry. Rename the connection, then request a new date range from the
same OpenCode connection. The tool returns an approved execution without an
approval link. Use **Revoke access** and verify that the connection’s next
request needs approval and that its grant-backed pages and references stop
resolving. A separately approved one-time run retains its own lifetime.

Synced connection credentials can refresh after up to 31 days of inactivity.
The read grant expires exactly 30 days after owner approval. Credential renewal
keeps the connection authenticated and does not change the read deadline. The
Worker suite uses a loopback-only clock entry point to verify idle day 10, near
day 30, and the exact grant deadline.
Existing synced connections without offline access can approve one run. Refresh or reconnect
with `offline_access`, then start a fresh query before granting 30 days. The owner
page shows the proposed UTC expiry, and confirmation sets the exact deadline.

### Private first-phone staging rehearsal

The release Worker exposes `/v1/journal-staging` over HTTPS matching `PUBLIC_ORIGIN` (or loopback `127.0.0.1` for local rehearsal; non-loopback plaintext HTTP is rejected) when `RELEASE_SYNC_STAGING=true`, an authorized `RELEASE_SYNC_JOURNAL`, and the separate `RELEASE_SYNC` binding are configured. A new stage requires an inactive journal. The ordinary default `wrangler.jsonc` Worker keeps this route closed. Browser sign-in produces one short-lived approval bound to the originating installation, request and journal. The Android confirmation redeems it for a private staging credential, and fragment retries and checkpoint verification use that exact session. Staging keeps notes private until promotion.

Verified activation explicitly confirms the exact private checkpoint for that installation and journal. The Worker seals the verified prefix, then publishes the accepted snapshot, retired identities and feed cursor together in a journal transaction. The original installation can read the stored activation status after a lost reply. A matching confirmation retry finishes a prepared activation. Promotion opens the installation-authorized snapshot and feed at the recorded cursor.

`node --test test/release-staging.test.mjs` uses disposable stores to verify interrupted promotion, scoped agent access, and the exact snapshot.

After activation, **Sync pending notes** sends later saves from the same SQLite outbox. **Discard private upload** clears an unsealed stage and permits a fresh setup. **Return to local use** closes release reads and writes, reconciles the last pending fragment, and verifies the local journal before showing completion. Returning to local use retains the cloud history for separate owner cleanup.

Run `npm run check` and `node --test test/release-staging.test.mjs test/release-sync-lifecycle.test.mjs` from `agent-access/` for the Worker proofs. For the connected rehearsal, build both debug APKs with `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest -PreleaseStagingRehearsal=true`. From `agent-access/`, run `ANDROID_SERIAL=emulator-5554 node --test test/android-release-staging-probe.mjs` on a disposable emulator. The replay clears that emulator’s app journal, generates local credentials, and runs its own temporary release Worker and HTTPS relay.

Run `node --test test/d1-sql-contract.test.mjs` on Node.js 22.18 or later to replay the release journal migration history and check journal SQL in memory.
