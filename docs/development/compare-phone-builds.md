# Compare the phone builds

Install the [private GitHub prereleases](https://github.com/2coolchampion/activity-logger/releases) while signed in to GitHub. Open **Assets** on each release and tap its APK. The three launcher entries can coexist. The baseline shares the existing Activity Logger identity and signing certificate. Capture and Review have separate app IDs and store their own test logs.

| Build | Try this | Source branch |
|---|---|---|
| Activity Logger | Record a voice log from the widget, then write a note and check that both appear in order. | `compare/mvp` |
| Activity Logger Capture | Save a reusable writing starter, start a note from it and compare the effort with opening a blank editor. | `compare/capture` |
| Activity Logger Review | Make several notes, then find an older one by search, bookmark it and share notes you select. | `compare/review` |

Use the same short, disposable test observations in each app. For capture, check how many actions you need to start and whether interruptions lose anything. For review, check how quickly you can find a log you remember. If a workflow feels better, record the action or feature that made the difference.

## Source and test data

Each release tag identifies the exact source commit used to build that APK. The Capture and Review branches start from the same baseline and hold their additions in separate commits so individual features can be brought back into the baseline. Each alternative has its own application data. Uninstalling an alternative also removes its local test logs.

Google Drive authorization requires an Android OAuth registration for each application ID and the signing certificate. Use the same signing key when releasing an upgrade for a given application ID. The restore flow verifies the selected backup before importing into an empty profile.
