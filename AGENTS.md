# Working on Activity Logger

Read the [README](README.md) for what the Android app does today. Read the [development handbook](docs/development/handbook.md) before setting up a new environment, choosing a branch, or building a phone prerelease. For changes to the Worker, OAuth, or note sharing, read the [agent access guide](agent-access/README.md).

Until cloud sync ships, the phone owns the journal and shares copies of text notes only after the user selects them. Capture and playback work offline. Drive provides versioned restore. Use the existing application ID and signing certificate for upgrades on the owner's phone.

## Branch, check, and review

- Start from GitHub `main` on a short-lived `feat/`, `fix/`, or `docs/` branch and open a PR against `main`. Link the relevant issue and use `Closes #<number>` for an implementation ticket the PR completes.
- Use the PR checks and record test results before asking for review. For changes the owner wants to try on the phone, publish a signed `phoneTest` APK for the exact PR head with a higher `versionCode`. Put the prerelease link and phone checks in the PR before merge. Keep the signing environment restricted to the workflow from `main`.
- Read the [development workflow](docs/development/agent-workflow.md) for delegation, review readiness, and session handoffs. Keep decisions, blockers, and verification evidence in GitHub so a fresh Codex Cloud session can continue. See the [cloud sync Wayfinder](https://github.com/2coolchampion/activity-logger/issues/2) for the current design effort.

## Database and backup changes

Update the in-app [database changelog](app/src/main/assets/database-changelog.md) in the same change as any change to the database schema, persisted field meanings, migration, or backup format. Add a dated entry with database and backup format versions, changed fields and units, migration and restore behavior, and any limits on comparing old records with new ones. The app displays it under **Note history → Database changelog**.

Test upgrades and restores on fixtures or copies. Preserve existing journals and prior backup generations, and verify that the app can still read them.

## Handoff

When the owner expects a phone build, verify the published GitHub prerelease has the signed APK and points to the exact tested commit. When another agent needs to continue, push the source and put the commands, decisions, and remaining checks in the repository, pull request, or release notes. The handbook specifies how to verify each handoff.

For specialized workflows, use the [skills index](.agents/skills/INDEX.md) and read the matching skill when it applies.

## Agent skills

**Design discussions.** When the owner asks to work through an unresolved product or design decision together, read and use [grilling](.agents/skills/grilling/SKILL.md) before asking the first question. Use [grill-with-docs](.agents/skills/grill-with-docs/SKILL.md) when the decision needs a durable repo record. Answer factual questions directly.

### Issue tracker

Activity Logger uses GitHub Issues. See [Issue tracker](docs/agents/issue-tracker.md).

### Triage labels

The five triage roles use the matching GitHub label names. See [Triage labels](docs/agents/triage-labels.md).

### Domain docs

Activity Logger uses a single domain context. See [Domain docs](docs/agents/domain.md).
