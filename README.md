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
