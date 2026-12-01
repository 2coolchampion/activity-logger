# Activity Logger

An Android app for quickly capturing personal observations as raw voice recordings or typed notes.

## Project status

Activity Logger captures voice from the widget or app, autosaves typed notes, and shows both in one local history. Voice and note logs can be moved to Trash and restored within 24 hours. The app supports versioned Google Drive backup and verified restore into an empty journal once an authorized Drive account is connected.

The [MVP planning specification](docs/planning/mvp-planning-spec.md) records the acceptance criteria. The [phone build comparison](docs/development/compare-phone-builds.md) describes the baseline and the Capture and Review alternatives.

The [agent access service](agent-access/README.md) provides a read-only MCP for shared Activity Logger notes.

## Writing and revisiting notes

Home opens on **Today**. Use **Last 2 days** for today and yesterday, or **Show all** for the entire journal. Search covers all dates. The pencil starts a fresh note. Tap an existing row to continue writing. Swipe from the left edge to open the menu.

Use the clock in the editor to inspect a note’s history. Each keyboard edit keeps its input time. A pause of three seconds or a switch between adding, removing and replacing text starts a new group. Tap a group to see individual changes or tap **Replay** to play and scrub through the note. Replay shows the actual edit timestamps and shortens long pauses. Formatting stays with the note and leaves its last content-edit time intact. Use **Note history** in the menu to change the pause interval or read the database changelog.

Long-press a saved text note and select any other notes you want to share. Tap **Share with agents**, review the selected text previews and enter the owner access code if prompted. Agents can read a copy of the saved text and its timestamps. Share again to publish edits. A published copy stays available even if the local note moves to Trash. Use **Menu → Shared notes → Stop sharing** to remove a copy from agent access.

## Playback and Trash

While recording, pause to play or scrub the recording you have captured so far. The full-width waveform is the timeline. Resume to keep adding to the same recording, or use **Discard recording** in the app or notification to cancel it.

The play pill on a voice log starts or pauses quick playback. Tap or drag its waveform to seek. Pausing keeps the waveform open, and playing a different log collapses the previous card. Tap the card itself for the full player with the same waveform, five-second skips, loop, skip silence, and speed. New recordings save waveform data as part of capture. Older recordings are prepared as you browse, and both players reuse the cached waveform. Tap a note card to edit it.

Long-press any log to select it, then tap other cards and choose **Move to Trash**. Undo restores the batch. In Trash, long-press to select and use **Select all** or choose individual items, then **Delete permanently**. This removes the selected logs from the phone. Historical Drive backups may still contain them.

## Backup and restore

The [database changelog](app/src/main/assets/database-changelog.md) records how to read each generation of note and edit-history data. The same changelog is available in the app under **Note history**.

Each successful backup generation has a manifest, the extra `generation-*.json` file in Drive. It describes the complete journal at that point and refers to note and recording files by Drive ID, size and SHA-256. Unchanged files can be shared across generations. Repeated backups of the same verified state reuse its generation. Changes create a new generation, and earlier generations remain available.

Use **Menu → Backup and restore** to switch accounts, choose an accessible Drive folder, create a folder, or return to the default. The app uses Google's per-file Drive permission. Its folder list shows locations Google has made available to the app. Switching a destination copies future backups of the local journal to the new destination and retains earlier backups in their original location. Restore lists generations from the currently linked account and asks you to select one. The app checks the local journal before downloading and checks again before activating the restore. If a failed recording blocks restore, review it on the backup screen. Removing a failed attempt requires confirmation, including when it has retained audio.

Restore verifies checksums, validates the audio tracks and replays note changes against the saved text. Audio downloads stay in one private staging directory, which becomes the recordings directory when the database transaction succeeds. Note history is read from staging as it is validated and inserted. If the app closes before activation, it reconciles the staged restore on its next launch. Drive backup formats v1 and v2 are supported.

Automatic backups use an unmetered connection. **Back up now** offers a one-time choice on a metered connection. **Copy backup diagnostics** includes network status, scheduler state and recent backup outcomes.

If a file is deleted or edited in Drive, **Back up now** can repair the latest backup while you still have the local log. Restore can use an identical verified replacement in the same folder. If the content is unavailable, choose another generation or recover that file from Drive Trash. Drive edits never delete logs on the phone.

## Phone previews

Use one Activity Logger APK with the existing app ID and signing key. **Menu → Appearance and previews** lets you choose Light, Dark, or System and toggle note starters using the same local journal. The historical comparison APKs are separately installed experiments.

## Development

Use JDK 21, Android SDK Platform 36, and Build-Tools 36.0.0. In the Codex cloud environment, activate the installed toolchain first.

```bash
source /workspace/.activity-logger-toolchain/activate.sh
```

From the repository root, build, lint, and run the storage tests with the checked-in Gradle wrapper.

```bash
./gradlew :app:assembleDebug :app:lintDebug :app:testDebugUnitTest
```

The debug APK is at `app/build/outputs/apk/debug/app-debug.apk`. Install it on a test phone running Android 8.0 (API 26) or later using `adb install -r app/build/outputs/apk/debug/app-debug.apk`. In Codex cloud, run ADB with `HOME="$ANDROID_USER_HOME"` to use writable ADB state. Keep the same debug signing key across test upgrades.

### Phone test builds

Open [GitHub Releases](https://github.com/2coolchampion/activity-logger/releases) in your phone browser while signed in to GitHub. Open the requested test prerelease, expand **Assets**, and tap the Activity Logger APK. Open the downloaded file to install it.

To prepare a new test release, build the smaller phone test APK, lint it, and run its storage tests from the commit being tested.

```bash
./gradlew :app:assemblePhoneTest :app:lintPhoneTest :app:testPhoneTestUnitTest
```

The APK is at `app/build/outputs/apk/phoneTest/app-phoneTest.apk`. This build variant shrinks code and resources for cloud upload. Use the published Codex environment's existing debug signing key at `$ANDROID_USER_HOME/debug.keystore`. Verify the APK with `$ANDROID_HOME/build-tools/36.0.0/apksigner verify --print-certs` and compare its signer SHA-256 with the previous test release. A certificate change prevents installing the new APK over the existing app. Keep the signing key in the development environment and preserve it across environment rebuilds. Use a higher `versionCode` for a newer test build.

Push the tested commit to its feature branch and give each build a new tag such as `v0.1.0-test.1`. Publish a prerelease with the signed APK as an asset. In Codex, use the configured `ACTIVITY_LOGGER_RELEASE_TOKEN` as `GH_TOKEN` for the GitHub release commands. Record the tested commit, the APK checksum, the signer SHA-256, and the smoke-test focus in the release notes. Use GitHub's **Assets** section for APKs and keep generated build files out of Git.

### Voice capture smoke test

1. Add the Activity Logger **Record Voice** widget to the home screen. Tap it and grant microphone and notification access when prompted. Check that recording starts on subsequent taps without a permission prompt.
2. While speaking, go to another app or lock the phone. Open the ongoing notification and tap **Stop & Save**. Verify that the recording appears in Voice history and plays back. Repeat with airplane mode enabled.
3. Make another recording and save it from the notification. Tap **Undo** in the save notification within 10 seconds and verify that it leaves Voice history. Open **Trash**, restore the log, and verify its timestamp and playback.
4. Deny microphone access and try to start a recording. Verify that the app explains how to enable access and shows no recording in progress.
