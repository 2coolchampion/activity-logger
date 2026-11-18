# Compare the phone builds

Install the [private GitHub prereleases](https://github.com/2coolchampion/activity-logger/releases) while signed in to GitHub. Open **Assets** on each release and tap its APK. The three launcher entries can coexist. The baseline shares the existing Activity Logger identity and signing certificate. Capture and Review have separate app IDs and store their own test logs.

| Build | Try this | Source branch |
|---|---|---|
| [Activity Logger](https://github.com/2coolchampion/activity-logger/releases/tag/v0.2.0-mvp.1) | Record a voice log from the widget, then write a note and check that both appear in order. | `compare/mvp` |
| [Activity Logger Capture](https://github.com/2coolchampion/activity-logger/releases/tag/v0.2.0-capture.1) | Save a reusable writing starter, start a note from it and compare the effort with opening a blank editor. | `compare/capture` |
| [Activity Logger Review](https://github.com/2coolchampion/activity-logger/releases/tag/v0.2.0-review.1) | Make several notes, then find an older one by search, bookmark it and share notes you select. | `compare/review` |

Use the same short, disposable test observations in each app. For capture, check how many actions you need to start and whether interruptions lose anything. For review, check how quickly you can find a log you remember. If a workflow feels better, record the action or feature that made the difference.

## Source and test data

Each release tag identifies the exact source commit used to build that APK. The Capture and Review branches start from the same baseline and hold their additions in separate commits so individual features can be brought back into the baseline. Each alternative has its own application data. Uninstalling an alternative also removes its local test logs.

## Test Google Drive backup

For live Drive tests, register an Android OAuth client in a Google Cloud project with the Drive API enabled. Use the test account in the consent configuration. Register each app you intend to connect separately.

| Build | Android application ID |
|---|---|
| Activity Logger | `io.github.twocoolchampion.activitylogger` |
| Activity Logger Capture | `io.github.twocoolchampion.activitylogger.capture` |
| Activity Logger Review | `io.github.twocoolchampion.activitylogger.review` |

The comparison builds use signing certificate SHA-1 `35:C3:8E:C2:79:7B:81:80:57:07:22:1C:CA:E0:AB:23:C5:CD:4F:7C`. Keep the same signing key for updates. In the app, connect Drive, make a small backup on an unmetered network, and confirm that the displayed time advances after the backup completes. The restore flow verifies the selected backup before importing into an empty profile.
