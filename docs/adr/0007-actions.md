# Share one action contract across clients and MCP

Evolve the existing `agent-access/` Worker and single `/mcp` endpoint to retain OAuth consent, legacy `notes:synced-query` and `notes:synced-write` access, and per-connection provenance. Define each capability once with a thin `defineAction` in `packages/core/actions` for the UI, `POST /v2/actions/:name`, CLI and a small set of composable MCP tools. This keeps the existing Worker and push sync independent of the Nitro runtime and polling in `@agent-native/core`. [#90](https://github.com/2coolchampion/activity-logger/issues/90)

Verify tenant, actor, scopes and applicable grants on every call. Retain one-time read approvals and revocable 30-day grants per connection. Share sensitivity metadata, strict Zod input and output validation, operation ID deduplication, revision checks and write audits. Keep tool discovery private to the caller and emit validated MCP results as structured content and equivalent JSON text.

Separate `graph:write` from `schema:write`. An authorized schema editor can apply definitions immediately without per-change approval because immutable versions record authorship and give the owner one-click rollback. Reserve `media:write` for Phase 2. [#83](https://github.com/2coolchampion/activity-logger/issues/83)
