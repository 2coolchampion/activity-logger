# Activity Logger

Activity Logger is an Android journal for recording voice observations and writing notes. It saves both on the phone, offers versioned Google Drive backup and restore, and lets you share selected text notes with an agent. The app runs on Android 8.0 or later.

## Install on your phone

Sign in to GitHub in your phone browser and open the [Activity Logger prereleases](https://github.com/2coolchampion/activity-logger/releases). Open the test release you want, expand **Assets**, and download the `.apk`. Install it as an update so your journal stays on the phone. The release notes identify the version, exact source commit, and what to test.

## Record, write, and find logs

- Use **Record Voice** from the app or widget. Pause to play or scrub the recording so far, resume to continue, or use **Stop & Save** from the app or notification.
- Tap the pencil to write a note. The editor autosaves, and **Done** closes it. Use the clock to inspect or replay recorded edits. **Menu → Note history** has replay settings and the [database changelog](app/src/main/assets/database-changelog.md).
- Home opens on **Today**. Use **Last 2 days** or **Show all** to widen the feed, or search across all dates. Tap a voice log for the full player or use the play button on its card for quick playback.
- Long-press logs to select them and move them to Trash. Undo a recent move or restore logs from Trash within 24 hours. Previous Drive generations may still include a deleted log.

## Back up and restore

Open **Menu → Backup and restore** to link your Google account, choose a Drive folder, run **Back up now**, or restore a generation. Automatic backup uses an unmetered connection. The app also offers a one-time choice to run a manual backup on a metered connection.

A successful Drive generation contains a manifest with references and checksums for the journal's saved notes, edit history, formatting, and recordings. Earlier generations remain available. Restore checks the files and note history before applying a generation to an empty journal. The app supports Drive backup formats v1 and v2.

## Share selected notes with an agent

In 0.6.0, long-press one or more saved text notes and choose **Share with agents**. Review the selected notes and enter the owner access code when prompted. The agent can list or read the published text and its timestamps through MCP. Share a note again to publish its edits. Use **Menu → Shared notes → Stop sharing** to remove the published copy from agent access, including after moving the original to Trash. [Agent access setup](agent-access/README.md)

## Develop Activity Logger

Start with the [development handbook](docs/development/handbook.md). It covers the app's boundaries, how to build and test in a fresh environment, and how to publish a signed APK from an exact commit for phone review. [Agent instructions](AGENTS.md)
