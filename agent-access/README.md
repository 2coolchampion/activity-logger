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
2. Review and apply the pending `RELEASE_SYNC` migrations before deploying. The ordered production history lives in `fixture-migrations/` and runs from `0001` through `0012`.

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

## Run local checks and tests

Use Node.js 22.18 or later from `agent-access/`.

```sh
npm ci
npm run check
node --test test/d1-sql-contract.test.mjs
npm test
```

- `npm run check` runs `wrangler types --check`, strict TypeScript (`tsc --noEmit`), Biome v2, Knip, and dependency-cruiser.
- The fast D1 contract suite uses in-memory SQLite to replay migrations and verify journal SQL.
- `npm test` runs the full suite, including disposable local Wrangler tests for OAuth, MCP, and the journal lifecycle.
