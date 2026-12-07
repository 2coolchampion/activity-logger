# Activity Logger agent access

The Android app publishes selected saved text notes as copies. Cloudflare D1 stores the copies and Workers KV stores OAuth grants. The phone owns the original journal and handles Drive backup and restore. See the [app guide](../README.md#share-selected-notes-with-an-agent) for sharing and removal.

## Connect an agent

The current endpoint is `https://activity-logger-agent-access.franvidicek.workers.dev/mcp`. Sign in with the owner access code on Activity Logger's browser consent page. Each client receives its own OAuth tokens with `notes:read`. Access tokens last 15 minutes. Refresh grants last up to seven days. Rotating the owner access code invalidates note reads under existing grants. The Android app uses that owner code for its separate HTTPS sharing endpoint, `/sharing/notes`.

OpenCode V2 has been tested with the live Worker through its web interface. To add the MCP to all projects on your OpenCode server, run `opencode mcp add activity-logger --global --url <MCP URL>` on the host. Use `/mcps` or `opencode mcp auth activity-logger` to sign in. For `opencode serve`, use `--server <OpenCode server URL>` on commands that check or authenticate the running server so they target the instance your browser uses. [OpenCode MCP setup](https://opencode.ai/docs/mcp-servers/)

After **Allow read access**, your browser opens the callback. If it lands on a loopback URL the browser cannot reach, paste the full URL from the address bar into OpenCode's sign-in dialog. If Activity Logger says the request could not be verified, start a fresh sign-in in OpenCode. An approval can be used once. Mobile clients paired to an OpenCode server use that server's MCP connection. [OpenCode remote OAuth flow](https://opencode.ai/docs/mcp-servers/#browser-on-another-machine)

The MCP exposes two read tools.

- `list_shared_notes` lists note IDs, timestamps, capture time zones, and previews for an inclusive `from` and exclusive `to`. Use RFC 3339 timestamps with UTC offsets. `time_field` defaults to `created_at`. Use `edited_at` for recorded content edits. Follow `next_cursor` with the same window and field.
- `get_shared_note` reads the saved text for one shared note. If it returns `next_offset`, pass that offset to continue. Offsets count Unicode code points. A note with an inherited save time reports `legacy_saved_at` and a null `edited_at`.

## Test locally

From `agent-access/`, use Node.js 22 or later.

```sh
npm ci
npm run check
npm test
```

The suite starts a disposable local Worker and database. It covers OAuth discovery, PKCE, consent, refresh and revocation. An MCP client reads fixtures on both supported protocol versions and verifies visibility after publishing, replacing and removing synthetic phone notes.

### Verify resumable private text staging

The staging test starts a separate local Worker and D1 binding from `wrangler.staging-fixture.jsonc`. From **Menu → Local migration preview → Open staged upload journal**, Android previews a disposable journal and opens the private staging upload with a fixture-only HTTPS origin and key. Each acknowledged batch belongs to one stage. The Worker recomputes an exact checkpoint from its stored batches, and Android compares it with its own journal and staged deletions.

Run the Android connected tests on a disposable emulator to build the fixture APKs. From `agent-access/`, run `node --test test/android-staging-probe.mjs` with `ANDROID_SERIAL` set to the emulator. The staging test harness applies the fixture migrations and runs `fixtures/synced-query-legacy-setup.sql` on its disposable `NOTES` database before seeding the isolation checks. The probe drops requests before commit and replies after commit using a loopback HTTPS relay. It uses the normal editor and Trash to exercise later saves, restarts Android, verifies the resumed stage, and checks that altered staging data fails verification. The local Worker suite also verifies that ordinary readers cannot see staged text.

### Verify activation of the staged fixture

Run `node --test test/migration-activation.test.mjs` from `agent-access/` for the
fresh-D1 activation, legacy cutoff, and authorized read proof. In a separate
disposable fixture, follow **Menu → Local migration preview → Open staged upload
journal**, verify the private upload, then confirm **Activate sync**. The emulator
probe exercises this screen and the ordinary editor, including post-verification
tampering, a committed activation with a lost reply, and recovery after restarting
Android. Android checks `GET /v1/staging-fixture/<session>/activation` before
reporting sync active or sending later saves. This path uses the staging Bearer
credential. A confirmed sealing request can resume after the separate legacy copy
database has closed publication and agent reads. The sealed checkpoint stays private
until that same intent finishes promotion. Once the owner has confirmed, Android
checks again after interruption while the journal is open.

The staging fixture uses `wrangler.staging-fixture.jsonc`. Apply fixture migrations
to `STAGE` and the selected-copy migration plus
`fixtures/synced-query-legacy-setup.sql` to `NOTES`. Migration 0005 preserves private
batches in `STAGE`, which also holds the accepted journal tables. Fresh activation
uses an empty accepted journal. The integrated fixture does not load the
pre-activated query sample into that journal. A second client authenticated with
`FIXTURE_KEY_B` can read `GET /v1/fixture/snapshot` after activation. It returns
saved notes, retired IDs, and the matching opaque `cursor`. Each migrated saved
note also includes its exact `migration` payload, reconstructed from immutable
fragments so long history does not have to fit in a D1 row. Continue by sending
that cursor to `GET /v1/fixture/changes?after=<cursor>` for subsequent accepted
revisions. The staging key writes one ordered Android stream. The ordinary
fixture keys read that accepted journal. Use the staging fixture only with
disposable data. The fixture batches fragment reads and exercises a 105-note
snapshot and a 100-revision feed page. Full-journal resource limits remain part
of the real-journal rollout gate.

For a manual fixture test, apply the migrations with `npx wrangler d1 migrations apply NOTES --local` and seed with `npx wrangler d1 execute NOTES --local --file fixtures/sample-notes.sql`. Generate a local owner code with `openssl rand -hex 32`, store it in the ignored `.dev.vars` as `OWNER_ACCESS_CODE`, and run `npm run dev`. The endpoint is `http://127.0.0.1:8787/mcp`. Run the list tool for November 28, 2026 UTC. It returns `sample-b`, `sample-a`, and `sample-start` in that order. A remote automated run using these fixtures takes `WORKFLOW_ORIGIN` and `WORKFLOW_OWNER_CODE` from the shell. Use a disposable fixture deployment for that run.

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

1. Sign in to the owner's Cloudflare account with `npx wrangler login`. Look up the existing Worker `activity-logger-agent-access`, D1 databases (`activity-logger-shared-notes` for `NOTES` and the dedicated D1 database for `RELEASE_SYNC`), and KV namespace `activity-logger-agent-access-oauth-kv`. Use `npx wrangler d1 list` and `npx wrangler kv namespace list` or the dashboard for the IDs.
2. Copy `wrangler.deploy.example.jsonc` to the ignored `wrangler.deploy.json` (keeping the default `wrangler.jsonc` untouched for local selected-copy tests). Set the Cloudflare `account_id`, the D1 `database_id` under `NOTES`, the dedicated D1 `database_id` under `RELEASE_SYNC` (with `"migrations_dir": "fixture-migrations"`), and the KV `id` under `OAUTH_KV`. Set `PUBLIC_ORIGIN` to `https://activity-logger-agent-access.franvidicek.workers.dev` without a trailing slash (matching `PRODUCTION_ORIGIN` in [NoteSharing.kt](../app/src/main/java/io/github/twocoolchampion/activitylogger/NoteSharing.kt)), `RELEASE_SYNC_READS` to `"true"`, `RELEASE_SYNC_STAGING` to `"true"`, and `RELEASE_SYNC_JOURNAL` to the production journal identifier (for example `"primary-journal"`).
3. Apply remote D1 migrations for both `NOTES` and `RELEASE_SYNC`, provision the initial inactive journal manifest row in `RELEASE_SYNC`, and deploy:

```sh
npx wrangler d1 migrations apply NOTES --remote --config wrangler.deploy.json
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

The update proof starts the Worker with sync versions **1 and 2** and enrolls the older APK with sync version **1**. It restarts the Worker with only **2** on the same origin and D1. Android saves “Walked 10 minutes.” in the regular editor. It restarts with the Android connection cut to verify **Update required to sync**, **Update app**, and **Saved on this device**. Client B adds a cloud change before the usual debug APK, which uses sync version **2**, is installed over the older APK. The probe records both Android version codes and verifies that the new APK keeps the local edit when the fixture has removed its access. It restores fixture access, verifies catch-up, and drops the first write reply to confirm that a retry returns the same accepted operation and feed entry.

Authenticated clients send `X-Fixture-Sync-Version`. The Worker treats a missing header as fixture version **1** to support older previews and the existing second-client script with the default `FIXTURE_SUPPORTED_SYNC_VERSIONS` of `1,2`. Unsupported fixture versions receive HTTP 426 with `update_required`. If the fixture runs with only **2**, set `FIXTURE_SYNC_VERSION=2` when using the second-client script. The compatibility settings here apply to synthetic fixtures.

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
installing dependencies. The test starts the release entry point on loopback
with separate disposable D1 databases for selected copies and synthetic journal
notes, and disposable OAuth KV. It follows the owner approval forms and checks
pending results, approval, continuation, note detail, and the journal boundary
over the MCP protocol. It also checks selected-copy reads and owner cleanup
through the existing routes.

`wrangler.release-rehearsal.jsonc` explicitly enables synced reads for its
synthetic journal. The default `wrangler.jsonc` enables the selected-copy service.
Synced reads require their flag, binding, configured journal manifest and schema.
The selected-copy fence has its own state in `NOTES`. The release entry point
keeps the fixture routes closed. The routing test seeds already-accepted
synthetic revisions. The [first-phone rehearsal](#private-first-phone-staging-rehearsal)
uses the separate, explicitly enabled loopback staging and activation routes.

## Test approved synced-text reads

Use the separate local query fixture and a new persistence directory. The fixture
combines synthetic accepted revisions with a separately seeded selected-copy
database. Generate a local owner code and two fixture keys for the environment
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
npx wrangler d1 migrations apply NOTES --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc
npx wrangler d1 execute NOTES --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc --file fixtures/synced-query-legacy-setup.sql
npx wrangler d1 execute SYNC --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc --file fixtures/synced-query.sql
npx wrangler d1 execute NOTES --local --persist-to "$fixture_dir" --config wrangler.query-fixture.jsonc --file fixtures/synced-query-legacy.sql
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
  UTC and Europe/Zagreb boundary cases, private staged text, and a legacy copy
  with the bike's ID. Use a separate OpenCode connection with
  `notes:read offline_access` to verify the legacy tool surface.
- To sync a third note between pages, send a fixture operation with
  `journalId: "synthetic-walk"`, a fresh operation UUID, note ID
  `10000000-0000-4000-8000-000000000023`, `baseRevision: null`,
  `text: "Walked 5 minutes."`, and `occurredAt: "2026-12-02T10:00:00Z"`.
  Send it to `POST /v1/fixture/operations` with a fixture key.
  `fixtures/synced-query-delete-lunch.sql` simulates withdrawing lunch from
  current visibility while keeping its fixture history for the isolation test.

### Verify the 30-day grant and fixture cutover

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
day 30, the exact grant deadline, and the legacy seven-day credential lifetime.
Connections signed in before this change can approve one run. Refresh or reconnect
with `offline_access`, then start a fresh query before granting 30 days. The owner
page shows the proposed UTC expiry, and confirmation sets the exact deadline.

Run the cutover simulation on the same disposable fixture after verifying a
legacy selected-copy read and both one-time and 30-day approval flows. Run the
legacy suspension first so the fixture closes publication and agent reads before
activation. The owner can still inspect and remove stored copies with the app’s
authenticated sharing API. On a previously seeded query fixture, run the
idempotent `synced-query-legacy-setup.sql` on `NOTES` and apply the new `SYNC`
migration before starting the updated Worker.

```sh
npx wrangler d1 execute NOTES --local --persist-to "$fixture_dir" \
  --config wrangler.query-fixture.jsonc --file fixtures/synced-query-legacy-cutover.sql
npx wrangler d1 execute SYNC --local --persist-to "$fixture_dir" \
  --config wrangler.query-fixture.jsonc --file fixtures/synced-query-cutover.sql
```

### Private first-phone staging rehearsal

The release Worker exposes `/v1/journal-staging` over HTTPS matching `PUBLIC_ORIGIN` (or loopback `127.0.0.1` for local rehearsal; non-loopback plaintext HTTP is rejected) when `RELEASE_SYNC_STAGING=true`, an authorized `RELEASE_SYNC_JOURNAL`, and the separate `RELEASE_SYNC` binding are configured. A new stage requires an inactive journal. The ordinary default `wrangler.jsonc` Worker keeps this route closed. Browser sign-in produces one short-lived approval bound to the originating installation, request and journal. The Android confirmation redeems it for a private staging credential, and fragment retries and checkpoint verification use that exact session. Staging keeps notes private and selected-copy access open.

Verified activation explicitly confirms the exact private checkpoint for that installation and journal. The Worker seals the verified prefix, suspends selected-copy serving and publication in `NOTES`, and publishes the accepted snapshot, retired identities and feed cursor in one journal transaction. The original installation can read the stored activation status after a lost reply. A matching confirmation retry finishes a prepared activation. Promotion opens the installation-authorized snapshot and feed at the recorded cursor.

Apply the `NOTES` migrations before running the updated Worker. The selected-copy fence stays effective independently of the sync routes and flags. The owner can still list and remove previously stored copies. `node --test test/release-staging.test.mjs` uses disposable stores to verify the cutover, interrupted promotion, scoped agent access and exact snapshot.

After activation, **Sync pending notes** sends later saves from the same SQLite outbox. **Discard private upload** clears an unsealed stage and permits a fresh setup. **Return to local use** closes release reads and writes, reconciles the last pending fragment, and verifies the local journal before showing completion. Returning to local use retains the cloud history for separate owner cleanup.

Run `npm run check` and `node --test test/release-staging.test.mjs test/release-sync-lifecycle.test.mjs` from `agent-access/` for the Worker proofs. For the connected rehearsal, build both debug APKs with `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest -PreleaseStagingRehearsal=true`. From `agent-access/`, run `ANDROID_SERIAL=emulator-5554 node --test test/android-release-staging-probe.mjs` on a disposable emulator. The replay clears that emulator’s app journal, generates local credentials, and runs its own temporary release Worker and HTTPS relay.
