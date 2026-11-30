# Activity Logger agent access

The first milestone is an authenticated MCP lookup of fictional activity-log notes. The Android baseline is `v0.5.2-test.1`, which uses SQLite v3 and supports Drive backup formats v1 and v2. The phone owns the journal. A later Android sharing action will copy selected saved text notes to the shared collection. This milestone uses fixture data in that collection.

Cloudflare Workers hosts the MCP endpoint. D1 stores the shared copies, and Workers KV stores OAuth grants. The service uses the official MCP TypeScript SDK and Cloudflare's OAuth provider. MCP tool definitions and queries live separately from the Worker entry point so another host can reuse them. Antigravity can call the endpoint directly. OpenCode can run on a computer or in a Codespace you start on demand, with its web interface or Android app connected to that instance.

## The tools

- `list_shared_notes` lists note IDs, timestamps, capture time zones, and previews for an inclusive `from` and exclusive `to`. Use RFC 3339 timestamps with UTC offsets. `time_field` defaults to `created_at`. Use `edited_at` for recorded content edits. Follow `next_cursor` with the same window and field.
- `get_shared_note` reads the saved text for one shared note. If it returns `next_offset`, pass that offset to continue. Offsets count Unicode code points. A v0.5.2 note with an inherited save time reports `legacy_saved_at` and a null `edited_at`.

The browser consent page asks for an owner access code and offers `notes:read`. Clients receive their own OAuth tokens. Access tokens last 15 minutes, and refresh grants last up to seven days. Changing the owner access code makes grants issued under the old code unusable for note reads. Store the code as a Worker secret and use it in the consent page.

## Test locally

```sh
npm ci
npm run check
npm test
```

The test starts a Wrangler Worker with disposable local data and an owner code. It covers OAuth discovery, PKCE, consent, refresh and revocation. An official MCP client then runs both tools using the July 2026 protocol and its legacy fallback. A separate local smoke test verified OpenCode V2 sign-in and both tool calls with a scripted test provider.

For a manual test, use `npx wrangler d1 migrations apply NOTES --local` and `npx wrangler d1 execute NOTES --local --file fixtures/sample-notes.sql` on a fresh local database. Generate an owner code with `openssl rand -hex 32`, store it in the ignored `.dev.vars` as `OWNER_ACCESS_CODE`, and run `npm run dev`. The MCP URL is `http://127.0.0.1:8787/mcp`. A remote client needs the live HTTPS Worker URL.

## Deploy to a Cloudflare account

1. Run `npx wrangler login`. Create a D1 database and a KV namespace and copy their IDs into the existing binding entries in a local `wrangler.deploy.json` copied from `wrangler.jsonc`.
2. Set `PUBLIC_ORIGIN` to the exact HTTPS Worker origin with no trailing slash. Use the same origin for discovery, registration, and tool calls.
3. Run `npx wrangler d1 migrations apply NOTES --remote --config wrangler.deploy.json`. For a pilot database, load the fictional notes with `npx wrangler d1 execute NOTES --remote --config wrangler.deploy.json --file fixtures/sample-notes.sql`.
4. Run `npx wrangler deploy --config wrangler.deploy.json`, then `npx wrangler secret put OWNER_ACCESS_CODE --config wrangler.deploy.json` to add your generated code. The note endpoint requires the configured secret before it can serve reads.

The Worker advertises client ID metadata documents for automatic OAuth setup. If an intended client needs dynamic registration, set `ENABLE_DCR` to `true` in the deployment variables. For a live smoke test using only the fixture database with dynamic registration enabled, run `npm test` with `WORKFLOW_ORIGIN` and `WORKFLOW_OWNER_CODE` set in your shell.

## Connect a harness

In Antigravity, add an MCP server with `serverUrl` set to the HTTPS Worker URL ending in `/mcp`, then complete the browser consent flow.

In OpenCode V2, run `opencode mcp add activity-logger --url <MCP URL>` in the project you want to use. Select it in `/mcps` or run `opencode mcp auth activity-logger` to authorize. From a remote host such as a Codespace, OpenCode may ask you to paste the full OAuth callback URL into its sign-in dialog. You can then use the same OpenCode instance from its web interface or pair the Android app to it. Stopping a Codespace stops its OpenCode process. The Worker is hosted independently. [OpenCode MCP setup](https://opencode.ai/docs/mcp-servers/)

For the fixture check, ask the agent to list notes created on November 28, 2026 UTC and read the newest one. The list should contain `sample-b`, `sample-a`, and `sample-start` in that order. The newest note suggests selecting several notes to share in one step.
