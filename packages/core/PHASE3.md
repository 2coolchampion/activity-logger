# Phase 3 core actions

Run the shared migrations through 0008 before enabling these actions. The default registries omit `phase3ActionModule`. Register `read_skill` for enabled readers and the other module actions only with the additional connection-specific Playbook grant. The store checks both live provider callbacks. Owner mode and secret access never lift the export mask.

## Runner workflow

1. Use `schema_apply` and `trait_set` for the numeric `runner.quota` and the other runner fields described in the View compiler. Create a Resolver Slot targeting a policy Entity and order its outgoing `runner_candidate` Edges. Add another runner for exhaustion.
2. Call `playbook_define` with a new operation ID, the primary runner as `sensor_id`, the policy as `policy_id`, the Container as `view_id` and an optional Scope. This also requires schema write permission. The category markers accept separate versioned custom Traits alongside legacy Candy data. The action provisions an inbox tied to that Playbook. No graph value selects a URL or executable.
3. Call `playbook_preview` with `playbook_id`, the same Scope and optional hypothetical `quota`. Only the current View can be deployed. Preview never reserves a run. Global fields are overlaid by the requested Scope. The reviewed quota Sensor reads the canonical numeric Trait in Postgres. It does not contact a billing service.
4. Pass the returned revision as `base_revision`, plus `source_revision`, Playbook identity, Scope and a new `operation_id` to `sensor_refresh`. Preview again and submit the new revisions to `playbook_deploy`. Read the authorized compiled JSON with `playbook_delivery`. Use `playbook_history` with the returned `run_id` to replay a decision. A refresh expires in five minutes. Pending work older than 30 seconds shows failed health.
5. Retry a lost response with the same operation, actor and connection. The first transaction reserves the operation and records intent. Dispatch, inbox replacement, evidence, health and the final receipt commit together. Recovery can resume an intent or return its completed receipt. Revisions bind all candidates, the selected Scope, graph definitions, fact and destination version.

The Sensor supplies the single quota event through `triggers` and the quota input through `feeds`. A `transition` points to a policy with event `quota`, a nonnegative priority and guard `always`, `available` or `exhausted`. Lowest eligible priority wins. Duplicate winners fail. The executor must be the provisioned inbox and the resource must have purpose `view`. Execution is bounded to one transition per request.

## Evidence and Candy

The existing job row pins the run plan, ordered lazy log Entity references and a digest over both the plan and recorded steps. Managed Traits prevent graph writers from creating trusted evidence. The eager health invalidation prompts a fresh authorized projection. Consumers can request history after a rule edit while all original dependencies remain permitted. A diagnostic replaces unverified trace contents.

Candy keeps the Phase 2 control actions and audit links. When enabled, paid jobs additionally require execution consent, administration and media write access. The provider remains responsible for single-image decoding and alpha validation. Paid jobs keep their reservation on uncertain outcomes and cannot be reclaimed after dispatch. Use `candy_history` to find run IDs. Standalone event/model/time summaries lack trace evidence and remain unverifiable. Reconfigure an abandoned trial before starting a new one. Never infer billing or provider quality from local doubles.

## Skill Views

Set a `#skill` object with string name, description and version, plus a triggers array of strings. Supply content via the canonical text stream, an active imported text document or a string `skill.content` Trait. The View appends resolved slot instructions and ordered includes or transclusions. Only root `has_resource` Edges with a single `relative_path` property produce files. Scripts are inert UTF-8 text. Uncertain or protected dependencies, including protected Spans, suppress the entire export even for privileged readers.

Call `read_skill` with `skill_id` and optional `scope`. The manifest includes SKILL.md. The digest hashes the JSON array of ASCII-sorted path and SHA-256 pairs. Limits are 64 resources, 256 KiB total and eight path components. The compiler visits at most 128 nodes and rejects cycles.

The trusted directory adapter calls `authorize_skill_deployment` with the same input plus destination `harness`. Compare digest and source revision immediately before activation. Only compare or recover prior trees with identical lineage. A dependency topology change intentionally blocks disclosure of prior paths. The directory adapter owns local target checks, atomic installation and audit.
