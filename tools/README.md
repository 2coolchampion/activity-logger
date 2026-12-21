# Deploy a reviewed skill directory

See the [core integration guide](../packages/core/README.md) for skill View compilation, manifest limits, authorization and deployment recovery.

Use Node 22.13+ on a local POSIX filesystem with symlinks, atomic rename, directory fsync and file locking. Node 22 may print an experimental warning for its built-in SQLite module, which holds a process lock. No package install is needed.

## Configure one harness

Use a trusted owner account and a trusted HTTPS Worker origin. Enable graph actions, the library and Playbooks on the Worker. The OAuth connection needs `graph:read`, `graph:write` and separate Playbook execution consent. If the tenant has no managed run schemas, first provision them through a schema-authorized Playbook definition or use a connection with additional `schema:write` for the first deployment. Supply its bearer token through `ACTIVITY_LOGGER_TOKEN` from a secret manager. Keep tokens out of files, arguments and logs.

Create two separate owner-only directories (mode 0700) under trusted parents. Give this skill a dedicated, initially empty state directory. The harness root may contain unrelated files. Reserve `current` for the Deployer and point the harness at `root/current/SKILL.md`. The harness should resolve `current` once per load and read all resources from that version. Treat resources as data. Files have no execute bits.

Keep the local configuration outside the harness in an owner-controlled file. Use canonical absolute paths without symlinks. The CLI refuses deployment unless explicitly enabled. The only accepted destination grant is `harness`. Graph data cannot choose a filesystem path or Worker origin.

```json
{
  "enabled": true,
  "origin": "https://worker.example.org",
  "skill_id": "11111111-1111-4111-8111-111111111111",
  "scope": "global",
  "destination": "harness",
  "root": "/home/owner/skills/review",
  "state": "/home/owner/.local/state/review"
}
```

## Review and apply

```sh
node tools/deploy-skill.mjs preview /absolute/config.json
node tools/deploy-skill.mjs apply /absolute/config.json PREVIEW_ID
node tools/deploy-skill.mjs rollback /absolute/config.json CURRENT_ID
```

Review the private preview JSON locally. It lists added, replaced and removed paths and the same manifest and digest as an authorized `read_skill`. Preview writes only to private state for locking, audit and interrupted operation recovery. Use the returned `preview_id` for apply. It binds the bundle, source revisions, authorization lineage, local configuration, directory identities and expected installed version. Use the latest `current_id` for explicit rollback by one version. Rollback creates a new activation ID so prior previews stay invalid.

Each operation calls `POST /v2/actions/authorize_skill_deployment`. The Worker checks the installed release against its verified run and independently checks any requested recovery version. Adding or removing a resource can change lineage. The previous version must still be permitted, including resources disconnected from the current graph. A missing run, excluded contributor or protected Span blocks disclosure. Older local receipts without an operation ID cannot prove authorization. Preserve that private state and use a new empty destination and state directory for a fresh installation.

Apply and rollback both use `POST /v2/actions/skill_deployment_step`. The Worker records intent, verifies the compiled revision and bindings again, then records dispatch. The CLI checks the staged and installed trees before switching. It reports the observed outcome with the original operation ID. Inspect the returned `run_id` with `playbook_history`. Disabling access stops future deployments. Previously exported bytes remain local.

## Recover and verify

The atomic switch of `current` commits the installation. After interruption, run preview again. The CLI checks the observed pointer against the recorded switch, verifies the selected release and reports success or failure without repeating the switch. The CLI retains the pending record until the Worker acknowledges the outcome. A lost response can therefore be reconciled on the next invocation. If a tree has drifted, the pointer is unexpected or authorization fails, the CLI refuses to publish. Inspect the configuration and private state locally before retrying. Never edit managed files in place.

State includes versioned trees, checksummed receipts and a private `audit.jsonl` with operation UUIDs, times, verbs and outcomes. Protect the entire directory as skill content. Retained versions consume disk space. A crash while writing a release can leave unreferenced files in private state. Integrity checks assume trusted local ownership and exclusive management by the CLI. Worker authorization and a local rename cannot be one distributed transaction.

Run `node tools/deploy-skill.test.mjs` for disposable filesystem tests with synthetic Worker responses. Live OAuth, permission changes on the real Worker and actual harness delivery still require separate verification.
