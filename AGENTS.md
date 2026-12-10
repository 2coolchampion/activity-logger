# Working on Activity Logger

Read the [README](README.md) for current app behavior. Use the [development handbook](docs/development/handbook.md) for environment setup, branches, builds, and phone prereleases. Read the [agent access guide](agent-access/README.md) for Worker, OAuth, or Cloud Sync changes.

## Product invariants

- The phone owns the offline journal. Google Drive backup formats v1 and v2 provide versioned restore.
- Opt-in Cloud Sync connects text notes to `primary-journal` in Cloudflare D1 (`RELEASE_SYNC`). Agent access uses explicit OAuth scopes `notes:synced-query` and `notes:synced-write`, with owner consent and read approvals.
- Preserve the application ID and signing certificate for in-place upgrades on the owner's phone.
- Keep `RecordVoiceWidgetReceiver`, `CloudSyncWorker`, and `DriveBackupWorker` at their frozen FQCNs in `io.github.twocoolchampion.activitylogger`.
- Sync uses optimistic revision checks and explicit conflict recovery on whole-note snapshots. The [live-editing experiment](docs/development/live-editing-prototype.md) ruled out CRDTs.

## Changes and handoff

- Follow the [development workflow](docs/development/agent-workflow.md) for batching, review, CI, and merge. Keep decisions, blockers, and verification evidence in GitHub.
- Build in the real app and Worker behind a runtime flag or disposable test journal toggle, backed by Drive backups and automated tests. Use separate rehearsal stacks or APKs only when the owner requests them.
- Use the [phone prerelease runbook](docs/development/handbook.md#publish-a-phone-test-on-github) for installable milestones.

## Database and backup changes

Update the in-app [database changelog](app/src/main/assets/database-changelog.md) when the persisted app schema, field meaning, migration, or backup format changes. Record the date, database and backup versions, changed fields and units, migration and restore behavior, and any limits on comparing old and new records. The app displays it under **Note history → Database changelog**.

Test upgrades and restores on fixtures or copies. Preserve existing journals and prior backup generations and verify the app can still read them.

## Agent skills

- Find task-specific workflows in the [skills index](.agents/skills/INDEX.md).
- Use [grilling](.agents/skills/grilling/SKILL.md) before the first question in an unresolved design discussion. Use [grill-with-docs](.agents/skills/grill-with-docs/SKILL.md) when the decision needs a durable repo record. Answer factual questions directly.
- Follow the GitHub [issue tracker](docs/agents/issue-tracker.md) and [triage labels](docs/agents/triage-labels.md).
- Use the [domain docs](docs/agents/domain.md) for shared terminology and decisions in the repo's single domain context.
