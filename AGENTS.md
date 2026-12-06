# Working on Activity Logger

Read the [README](README.md) for what the Android app does today. Read the [development handbook](docs/development/handbook.md) before setting up a new environment, choosing a branch, or building a phone prerelease. For changes to the Worker, OAuth, or note sharing, read the [agent access guide](agent-access/README.md).

Until cloud sync ships, the phone owns the journal and shares copies of text notes only after the user selects them. Capture and playback work offline. Drive provides versioned restore. Use the existing application ID and signing certificate for upgrades on the owner's phone.

## Branch, check, and review

- Start from GitHub `main` on a short-lived `feat/`, `fix/`, or `docs/` branch and open a PR against `main`. Batch tightly coupled tickets that touch the same files into one cohesive PR when they fit cleanly in one session; link each relevant issue and use `Closes #<number>` for every ticket the PR completes.
- Keep PRs in **draft** while iterating locally so heavy CI does not churn on intermediate pushes. Mark the PR ready once local checks pass. Once exact-head CI passes (and any targeted Spec/Risk review for high-risk changes is addressed), the orchestrator or working agent is authorized to **squash-merge** the PR itself unless the work is explicitly labeled `rollout-gate` or `needs-owner-review`.
- Publish a signed `phoneTest` APK (exact PR head, higher `versionCode`, prerelease link) **only for user-facing milestone builds** the owner plans to install on their phone—not for intermediate slices, refactors, docs, or CI fixes. Keep the signing environment restricted to the workflow from `main`.
- **One real stack + feature flags:** Build features directly in the real app and Worker behind a runtime flag or disposable test journal toggle (protected by Drive backups and automated tests). Do not build stacked duplicate fixture/rehearsal layers or throwaway rehearsal APKs unless the owner explicitly requests one.
- Read the [development workflow](docs/development/agent-workflow.md) for delegation, batching, model tiering, review scope, and session handoffs. Keep decisions, blockers, and verification evidence in GitHub so any cloud agent session (Antigravity Remote, Codex Cloud, Gemini Web) can continue. See the [cloud sync Wayfinder](https://github.com/2coolchampion/activity-logger/issues/2) for the current roadmap.

## Database and backup changes

Update the in-app [database changelog](app/src/main/assets/database-changelog.md) in the same change as any change to the **real persisted app database schema, persisted field meanings, migration, or backup format**. Do not add changelog entries for internal test fixtures, probes, or rehearsal-only tables. When a real schema/backup change occurs, add a dated entry with database and backup format versions, changed fields and units, migration and restore behavior, and any limits on comparing old records with new ones. The app displays it under **Note history → Database changelog**.

Test upgrades and restores on fixtures or copies. Preserve existing journals and prior backup generations, and verify that the app can still read them.

## Handoff

When a milestone build is ready for the owner's phone, verify the published GitHub prerelease has the signed APK and points to the exact tested commit. When another agent needs to continue, push the source and put the commands, decisions, and remaining checks in GitHub (issue comments, PR, or release notes). The handbook specifies how to verify each handoff.

For specialized workflows, use the [skills index](.agents/skills/INDEX.md) and read the matching skill when it applies.

## Agent skills

**Design discussions.** When the owner asks to work through an unresolved product or design decision together, read and use [grilling](.agents/skills/grilling/SKILL.md) before asking the first question. Use [grill-with-docs](.agents/skills/grill-with-docs/SKILL.md) when the decision needs a durable repo record. Answer factual questions directly.

### Issue tracker

Activity Logger uses GitHub Issues. See [Issue tracker](docs/agents/issue-tracker.md).

### Triage labels

The five triage roles use the matching GitHub label names. See [Triage labels](docs/agents/triage-labels.md).

### Domain docs

Activity Logger uses a single domain context. See [Domain docs](docs/agents/domain.md).
