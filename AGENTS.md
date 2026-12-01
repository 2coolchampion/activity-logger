# Working on Activity Logger

Read the [README](README.md) for what the Android app does today. Read the [development handbook](docs/development/handbook.md) before setting up a new environment, choosing a branch, or building a phone prerelease. For changes to the Worker, OAuth, or note sharing, read the [agent access guide](agent-access/README.md).

Keep the phone's journal authoritative. Capture and playback work offline. Drive provides versioned restore. Share copies of text notes only after the user selects them. Use the existing application ID and signing certificate for upgrades on the owner's phone.

## Database and backup changes

Update the in-app [database changelog](app/src/main/assets/database-changelog.md) in the same change as any change to the database schema, persisted field meanings, migration, or backup format. Add a dated entry with database and backup format versions, changed fields and units, migration and restore behavior, and any limits on comparing old records with new ones. The app displays it under **Note history → Database changelog**.

Test upgrades and restores on fixtures or copies. Preserve existing journals and prior backup generations, and verify that the app can still read them.

## Handoff

When the owner expects a phone build, verify the published GitHub prerelease has the signed APK and points to the exact tested commit. When another agent needs to continue, push the source and put the commands, decisions, and remaining checks in the repository, pull request, or release notes. The handbook specifies how to verify each handoff.

For specialized workflows, use the [skills index](.agents/skills/INDEX.md) and read the matching skill when it applies.
