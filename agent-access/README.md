# Activity Logger agent access

Activity Logger 0.6.0 publishes selected saved text notes as copies. The phone owns the journal and handles Drive backup and restore. Long-press one or more text notes and choose **Share with agents**. The first request in an app session asks for the owner access code. Repeating the action replaces the shared copy with the current saved text. Use **Menu → Shared notes → Stop sharing** to remove a published copy, including after its local original has been deleted.

Cloudflare Workers hosts the MCP endpoint. D1 stores the shared copies, and Workers KV stores OAuth grants. The service uses the official MCP TypeScript SDK and Cloudflare's OAuth provider. MCP tool definitions and queries live separately from the Worker entry point so another host can reuse them. Antigravity can call the endpoint directly. OpenCode can run on a computer or in a Codespace you start on demand, with its web interface or Android app connected to that instance.

## The tools

- `list_shared_notes` lists note IDs, timestamps, capture time zones, and previews for an inclusive `from` and exclusive `to`. Use RFC 3339 timestamps with UTC offsets. `time_field` defaults to `created_at`. Use `edited_at` for recorded content edits. Follow `next_cursor` with the same window and field.
- `get_shared_note` reads the saved text for one shared note. If it returns `next_offset`, pass that offset to continue. Offsets count Unicode code points. A v0.5.2 note with an inherited save time reports `legacy_saved_at` and a null `edited_at`.

The browser consent page asks for an owner access code and offers `notes:read`. Clients receive their own OAuth tokens. Access tokens last 15 minutes, and refresh grants last up to seven days. Changing the owner access code makes grants issued under the old code unusable for note reads. Store the code as a Worker secret and use it in the consent page.

Android uses the owner code over HTTPS for the separate `/sharing/notes` route. The route publishes and removes `phone-` copies. MCP OAuth access tokens grant note reads through `/mcp`.

## Test locally

```sh
npm ci
npm run check
npm test
```

The test starts a Wrangler Worker with disposable local data and an owner code. It covers OAuth discovery, PKCE, consent, refresh and revocation. An official MCP client runs both tools using the July 2026 protocol and its legacy fallback. The test publishes, updates and removes synthetic phone notes and verifies their MCP visibility. A separate local smoke test verified OpenCode V2 sign-in and both tool calls with a scripted test provider.

For a manual test, use `npx wrangler d1 migrations apply NOTES --local` and `npx wrangler d1 execute NOTES --local --file fixtures/sample-notes.sql` on a fresh local database. Generate an owner code with `openssl rand -hex 32`, store it in the ignored `.dev.vars` as `OWNER_ACCESS_CODE`, and run `npm run dev`. The MCP URL is `http://127.0.0.1:8787/mcp`. A remote client needs the live HTTPS Worker URL.

## Deploy to a Cloudflare account

1. Run `npx wrangler login`, `npx wrangler d1 create activity-logger-shared-notes`, and `npx wrangler kv namespace create activity-logger-agent-access-oauth-kv`. Copy `wrangler.jsonc` to `wrangler.deploy.json` and fill in the D1 `database_id` and KV `id` from Wrangler's output.
2. Set `PUBLIC_ORIGIN` to the exact HTTPS Worker origin with no trailing slash. For `workers.dev`, use `https://activity-logger-agent-access.<account-subdomain>.workers.dev`. This origin serves discovery, sign-in, and tool calls.
3. Run `npx wrangler d1 migrations apply NOTES --remote --config wrangler.deploy.json`. For a pilot database, load the fictional notes with `npx wrangler d1 execute NOTES --remote --config wrangler.deploy.json --file fixtures/sample-notes.sql`.
4. Generate the owner access code with `openssl rand -hex 32` and save it in your password manager. Put `OWNER_ACCESS_CODE=<your code>` in a temporary file with permissions `0600`. Deploy with `npx wrangler deploy --config wrangler.deploy.json --secrets-file <path-to-secret-file>` and remove the temporary secret file. Use the owner code when granting access to a client.
5. Check `/health` on the deployed origin, then connect a harness to `/mcp` and try the fixture check below.

The Worker advertises client ID metadata documents for automatic OAuth setup. If an intended client needs dynamic registration, set `ENABLE_DCR` to `true` in the deployment variables. For a live smoke test against the fixture database, run `npm test` with `WORKFLOW_ORIGIN` and `WORKFLOW_OWNER_CODE` set in your shell. The test discovers dynamic registration when enabled and uses OpenCode's published client metadata otherwise.

## Connect a harness

In Antigravity, add an MCP server with `serverUrl` set to the HTTPS Worker URL ending in `/mcp`, then complete the browser consent flow.

In OpenCode V2, run `opencode mcp add activity-logger --url <MCP URL>` in the project you want to use. Select it in `/mcps` or run `opencode mcp auth activity-logger` to authorize. From a remote host such as a Codespace, OpenCode may ask you to paste the full OAuth callback URL into its sign-in dialog. You can then use the same OpenCode instance from its web interface or pair the Android app to it. Stopping a Codespace stops its OpenCode process. The Worker is hosted independently. [OpenCode MCP setup](https://opencode.ai/docs/mcp-servers/)

After selecting **Allow read access**, your browser opens OpenCode's callback URL. If the browser is on a different device from OpenCode and the loopback page fails to load, copy the full URL from the address bar into OpenCode's sign-in dialog. If Activity Logger says the sign-in request could not be verified, start a fresh sign-in in OpenCode. A submitted approval is single-use.

For the fixture check, ask the agent to list notes created on November 28, 2026 UTC and read the newest one. The list should contain `sample-b`, `sample-a`, and `sample-start` in that order. The newest note suggests selecting several notes to share in one step.

## Cloudflare preview verification

On November 30, 2026, the pilot ran on a 60-minute Cloudflare preview with six fictional notes in D1. The checked-in workflow test passed against the public HTTPS endpoint, covering dynamic client registration, PKCE, consent, refresh, revocation, and both note tools on current and legacy MCP versions.

OpenCode v2.4.3 signed in using its published client metadata and returned the expected three IDs and the full text of `sample-b`. A scripted model provider drove the two tool calls after OpenCode's hosted free provider returned a usage-limit error. A separate sign-in submitted the full callback URL through OpenCode's web API and reached connected status, exercising the flow for a browser on a different machine. Testing from the OpenCode Android app or an actual GitHub Codespace is still pending.

The final preview deployment rotated the owner code and disabled dynamic registration. The previous grant received HTTP 401. OpenCode signed in again with its published client metadata and completed both tool calls with the new grant.

## Persistent pilot verification

On December 1, 2026, the pilot was deployed to the owner's Cloudflare account with its own D1 database and KV namespace. Cloudflare placed the D1 database in Western Europe. The migration and all six fictional fixtures were applied. Dynamic registration is disabled on this deployment.

The public health check and live workflow test passed using OpenCode's published client metadata. OpenCode v2.4.3 also completed the callback-paste flow and returned the expected three note IDs and the full text of `sample-b` using the scripted model provider. A phone test and an Android sharing flow remain separate milestones.
