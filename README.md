# Activity Logger

An Android app for quickly capturing personal observations as raw voice recordings or typed notes.

## Project status

The first capture slice uses Kotlin, Jetpack Compose, and Jetpack Glance. The **Record Voice** widget starts a foreground microphone service. **Stop & Save** finalizes the recording and adds it to local history for playback. Undo is available in the app and in the save notification for 10 seconds. It moves the recording to Trash, where it can be restored for 24 hours.

Text capture, unified history, Google Drive backup and restore, and the release migration safeguards are later MVP slices. The [MVP planning specification](docs/planning/mvp-planning-spec.md) records the product requirements and acceptance criteria.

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

### Voice capture smoke test

1. Add the Activity Logger **Record Voice** widget to the home screen. Tap it and grant microphone and notification access when prompted. Check that recording starts on subsequent taps without a permission prompt.
2. While speaking, go to another app or lock the phone. Open the ongoing notification and tap **Stop & Save**. Verify that the recording appears in Voice history and plays back. Repeat with airplane mode enabled.
3. Make another recording and save it from the notification. Tap **Undo** in the save notification within 10 seconds and verify that it leaves Voice history. Open **Trash**, restore the log, and verify its timestamp and playback.
4. Deny microphone access and try to start a recording. Verify that the app explains how to enable access and shows no recording in progress.
