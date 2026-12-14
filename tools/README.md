# Deploy a reviewed skill directory

Use Node 22.13+ on a local POSIX filesystem with symlinks, atomic rename, directory fsync and file locking. Node 22 may print an experimental warning for its built-in SQLite module, which holds a process lock. No package install is needed.

## Configure one harness

Use a trusted owner account and a trusted HTTPS Worker origin. Enable graph actions, Phase 2 and Phase 3 on the Worker. The OAuth connection needs `graph:read`, `graph:write` and separate Playbook execution consent. Supply its bearer token through `ACTIVITY_LOGGER_TOKEN` from a secret manager. Keep tokens out of files, arguments and logs.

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

Each operation calls `POST /v2/actions/authorize_skill_deployment`. Apply and rollback repeat that check after staging and verify both trees before switching. The Worker must still authorize the same caller, skill, Scope, destination and contributing dependencies before a diff or recovery. A changed dependency graph can therefore block even a new preview. Keep the prior state private and use a fresh reviewed destination if the dependency set must change. Disabling access stops future deployments. Previously exported bytes remain local.

## Recover and verify

The atomic switch of `current` commits the installation. After interruption, run preview again. The CLI checks the observed pointer against the recorded switch, verifies the selected release and records the outcome without repeating the switch. If a tree has drifted, the pointer is unexpected or authorization fails, the CLI refuses to publish. Inspect the configuration and private state locally before retrying. Never edit managed files in place.

State includes versioned trees, checksummed receipts and a private `audit.jsonl` with operation UUIDs, times, verbs and outcomes. Protect the entire directory as skill content. Retained versions consume disk space. A crash while writing a release can leave unreferenced files in private state. Integrity checks assume trusted local ownership and exclusive management by the CLI. Worker authorization and a local rename cannot be one distributed transaction.

Run `node tools/deploy-skill.test.mjs` for disposable filesystem tests with synthetic Worker responses. Live OAuth, permission changes on the real Worker and actual harness delivery still require separate verification.
