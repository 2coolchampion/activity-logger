# Activity Logger

Activity Logger is an offline-first Android journal for voice recordings and rich text notes. It runs on Android 8.0 or later and stores the journal on your phone. Google Drive provides versioned backup and restore. Opt-in Cloud Sync connects text notes to scoped agent access through MCP.

## Install on your phone

Sign in to GitHub in your phone browser, open a test release, expand **Assets**, and download the APK. Install it as an update so your journal stays on the phone. The release notes identify the version, source commit, and what to test. [Activity Logger prereleases](https://github.com/2coolchampion/activity-logger/releases)

## Record, write, and find logs

- Tap **Record Voice** in the app or widget. Pause to play or scrub the recording so far, resume to continue, or use **Stop & Save** in the app or notification.
- Tap the pencil to write a note. Use the editor's rich text controls to format it. The editor autosaves, and **Done** closes it. Tap the clock to inspect or replay edits. **Menu → Note history** has replay settings and the [database changelog](app/src/main/assets/database-changelog.md).
- Home opens on **Today**. Choose **Last 2 days** or **Show all** to widen the feed, or search across all dates. Tap a voice log for the full player or use the play button on its card.
- Long-press notes or recordings to select them and move them to Trash. Undo a recent move or restore a log from Trash within 24 hours. Earlier backups may still contain deleted logs.

## Back up and restore

Open **Menu → Backup and restore** to link your Google account, choose a Drive folder, select **Back up now**, or restore a generation. Automatic backup uses an unmetered connection. For manual backups, you can allow a metered connection for one run.

Each Drive generation includes a manifest with file references and checksums for saved notes, formatting, edit history, and recordings. Earlier generations remain available. The app reads Drive backup formats v1 and v2 and verifies the selected generation before restoring it to an empty journal.

## Turn on Cloud Sync and agent access

Open **Menu → Cloud sync** and sign in as the owner. Review the saved text notes, start the private upload, then review and activate the verified journal. The upload includes note formatting and edit history. Recordings stay on the phone and in Drive backups.

You can keep using the journal offline. Saved text changes sync when the phone reconnects. Agents can query accepted revisions while the phone is offline if you grant `notes:synced-query` and approve a single query or give the connection a 30-day read grant. Separately opt in to `notes:synced-write` at OAuth consent to let an agent create or edit text notes. [Connect an agent](agent-access/README.md#connect-an-agent)

## Develop Activity Logger

Use the handbook to set up a development environment, run checks, and publish a signed phone preview from an exact commit. [Development handbook](docs/development/handbook.md) · [Agent instructions](AGENTS.md)

Start with the [core integration guide](packages/core/README.md) for Postgres migrations, library and media actions, hybrid search, Playbooks and skill Views.
