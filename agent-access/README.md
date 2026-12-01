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

For a manual fixture test, apply the migrations with `npx wrangler d1 migrations apply NOTES --local` and seed with `npx wrangler d1 execute NOTES --local --file fixtures/sample-notes.sql`. Generate a local owner code with `openssl rand -hex 32`, store it in the ignored `.dev.vars` as `OWNER_ACCESS_CODE`, and run `npm run dev`. The endpoint is `http://127.0.0.1:8787/mcp`. Run the list tool for November 28, 2026 UTC. It returns `sample-b`, `sample-a`, and `sample-start` in that order. A remote automated run using these fixtures takes `WORKFLOW_ORIGIN` and `WORKFLOW_OWNER_CODE` from the shell. Use a disposable fixture deployment for that run.

## Maintain the deployed Worker

1. Sign in to the owner's Cloudflare account with `npx wrangler login`. Look up the existing Worker `activity-logger-agent-access`, D1 database `activity-logger-shared-notes`, and KV namespace `activity-logger-agent-access-oauth-kv`. Use `npx wrangler d1 list` and `npx wrangler kv namespace list` or the dashboard for the IDs.
2. Copy `wrangler.jsonc` to the ignored `wrangler.deploy.json`. Set the Cloudflare `account_id`, the D1 `database_id` under `NOTES`, and the KV `id` under `OAUTH_KV`. Set `PUBLIC_ORIGIN` to `https://activity-logger-agent-access.franvidicek.workers.dev` without a trailing slash. This origin must match the sharing URL used by the [Android client](../app/src/main/java/io/github/twocoolchampion/activitylogger/NoteSharing.kt).
3. For a schema change, run `npx wrangler d1 migrations apply NOTES --remote --config wrangler.deploy.json`. Deploy with `npx wrangler deploy --config wrangler.deploy.json`. The existing Worker keeps `OWNER_ACCESS_CODE` in its secrets. Verify `/health` and the workflow with a disposable note, then stop sharing that note.

For a separate environment, create its own D1 database and KV namespace and use that environment's HTTPS origin. Set `OWNER_ACCESS_CODE` as a Worker secret using a new 64-character lowercase hex code. Dynamic client registration is off by default. Set `ENABLE_DCR` to `true` only for an environment that needs it. Keep fixture imports in the disposable environment.
