# Activity Logger development handbook

The working loop uses cloud agents (Antigravity Remote, Codex Cloud, Gemini Web) for development, GitHub for verification and handoffs, and a signed preview at user-facing feature milestones when the owner wants to install an app change on their phone.

## Product and engineering principles

- Build one native Android Activity Logger app in Kotlin and Jetpack Compose, with Glance for the home-screen widget. Keep voice and text capture fast and available offline. A successful save means the log is usable on the phone.
- The phone owns the journal. SQLite stores note text, edit history, and recording metadata. Audio stays in files. Google Drive keeps versioned, verifiable recovery copies. A successful backup means the manifest was published after its files were uploaded and verified.
- Share with agents only after explicit user selection. Cloudflare D1 holds copies of saved text and timestamps. MCP tools read those copies, and the app owner can publish or stop sharing. Editing or trashing the local note is separate from changing what's shared. [Agent access server](../../agent-access/README.md)
- Protect installed journals on upgrade. Preserve the application ID, signing certificate, capture timestamps, and compatibility with earlier backup generations. Test storage changes against synthetic data or copies. Keep the dated [database changelog](../../app/src/main/assets/database-changelog.md) current with **real persisted** schema, field meaning, migration, or backup changes (skip entries for internal test fixtures or rehearsal-only tables). Obtain a verified backup before a destructive migration.
- Keep the handoff in GitHub. Put decisions and commands that another developer needs in the repository. Record the tested commit, actual test results, and remaining phone checks in the prerelease or pull request. Keep account credentials, journal data, and signing keys in owner-controlled storage.

## Branches, builds, and review

1. Start from the current `main` on GitHub, create a short-lived `feat/`, `fix/`, or `docs/` branch, and open a PR against `main`. Batch tightly coupled tickets that touch overlapping files into one cohesive PR when practical. Include the issue number in the branch name when it helps discovery, link the issues in the PR, and use `Closes #<number>` for every implementation ticket the PR completes. Push the work so another agent can continue from GitHub.
2. Follow the [PR handoff](agent-workflow.md#prepare-and-merge-the-pr). Keep PRs in draft while iterating locally, then mark ready once local checks pass so exact-head [PR checks](../../.github/workflows/ci.yml) run cleanly. Publish a signed `phoneTest` prerelease only for user-facing milestone builds (using a higher `versionCode` for each installable revision).
3. Squash-merge the PR once exact-head CI passes (and any targeted Spec/Risk review for high-risk changes is addressed) unless the issue or PR carries `rollout-gate` or `needs-owner-review`. Delete the task branch after merge. Enable **Automatically delete head branches** under GitHub **Settings → General → Pull Requests** to have GitHub do that after merge. Preserve the prerelease tags and assets so the tested commits and APKs remain reproducible. Archived comparisons and versions are available under the [older test tags](https://github.com/2coolchampion/activity-logger/tags).

Treat the release tag as the source for reproducing an installed APK. Treat `main` as the starting point for the next task. A Cloudflare deployment is a separate operation. When a change needs a Worker deploy alongside an Android build, verify the live Worker can serve both the installed client and the new one and record what was deployed.

Use the [scope guide](agent-workflow.md) to choose between a single PR, a batched milestone PR, and a Wayfinder map. GitHub issues carry the design and proof between sessions. Start large, ambiguous efforts from a Wayfinder map, resolve the blocking decisions, and batch tightly coupled implementation slices onto one branch instead of colliding micro-PRs. [Cloud sync Wayfinder](https://github.com/2coolchampion/activity-logger/issues/2)

## Set up a fresh environment

- Clone [the private repository](https://github.com/2coolchampion/activity-logger), fetch the remote refs, and check the branch and commit you are building. Start at the [README](../../README.md) and [agent instructions](../../AGENTS.md). Use the branch or tag linked from an open pull request or a release when reproducing that work.
- Install JDK 21, the Android SDK command-line tools, Android SDK Platform 36 (`platforms;android-36`), Build-Tools 36.0.0 (`build-tools;36.0.0`), and platform-tools. Set `JAVA_HOME` and `ANDROID_HOME` for your environment and accept the SDK licenses you use. The checked-in Gradle wrapper selects the Gradle version. [Android SDK setup](https://developer.android.com/tools/sdkmanager)
- Run ordinary checks from the repository root. Development builds can use a separate device or emulator and a fresh debug key. Use the established key before building an upgrade for the owner's phone.

```sh
ACTIVITY_LOGGER_ANDROID_CI_MAVEN_MIRROR=true ./gradlew :app:assembleDebug :app:lintDebug :app:testDebugUnitTest
```

Setting `ACTIVITY_LOGGER_ANDROID_CI_MAVEN_MIRROR=true` routes Maven Central and Robolectric downloads through Google's official Maven Central mirror to avoid HTTP 429 rate limits in cloud containers (works across Antigravity Remote, Codex Cloud, and any other harness).

For changes under `agent-access/`, use Node.js 22 or later. Run `npm ci`, `npm run check`, and `npm test` from that directory. The test starts its own local Worker and fixture database. In resource-constrained cloud VMs (e.g., 2 CPUs / 7 GB RAM), run `./gradlew` and `npm test` **sequentially, not in parallel**, so local Wrangler Workers do not hit CPU/RAM contention timeouts. The [agent access guide](../../agent-access/README.md) covers the optional live service.

### Credentials that travel separately

| Access | What a fresh environment needs |
| --- | --- |
| GitHub | A connection that can fetch the private repo. For publication, verify it can push the branch, create the release, and upload an asset to `uploads.github.com`. |
| Android signing | The existing keystore from the owner or their secure storage. Provision it as `debug.keystore` under the build's `ANDROID_USER_HOME` before Gradle runs. The existing test app uses the Android debug key convention. Compare fingerprints with the last shipped APK. |
| Google Drive testing | A user-authorized Google account. For a test or replacement Google Cloud project, enable the Drive API and register the Android OAuth client for the application ID and its signing certificate SHA-1. Use a disposable journal or dedicated test account and folder. |
| Cloudflare | Owner-approved account access for deploys. Recover the Worker origin and D1 and KV bindings using the agent access guide. The owner access code lives in the Worker secret store and the owner's private records. |

In the original Codex Cloud environment, `/workspace/.activity-logger-toolchain/activate.sh` set the toolchain paths, and an injected `ACTIVITY_LOGGER_RELEASE_TOKEN` could be passed to `gh` as `GH_TOKEN`. In a fresh Cloud environment, confirm the toolchain, GitHub connection, signing, and upload access for the work you need to do.

## Publish a phone test on GitHub

### GitHub Actions preview

Once the [preview workflow](../../.github/workflows/phone-preview.yml) is on `main` and signing is configured, request it for an open PR whose source branch is in this repository. The PR checks run automatically. The agent can request a preview after the checks pass using an authenticated GitHub connection with Actions write access.

1. Bump `versionCode` in [app/build.gradle.kts](../../app/build.gradle.kts) above the last signed APK, including previews from other PRs. All builds installed on the same device share that sequence. Use release notes to find the last published value. The workflow rejects a version code already used in a published release carrying that metadata.
2. Get the exact PR head and request the workflow from `main`.

   ```sh
   pr_head_sha="$(gh pr view "$pr_number" --json headRefOid --jq .headRefOid)"
   gh workflow run phone-preview.yml --ref main \
     -f "pr_number=$pr_number" -f "commit=$pr_head_sha"
   ```

3. Use the link from the workflow run summary. The build job runs Gradle on the PR head with an ephemeral key. A separate job uses the established signing key to sign the APK and checks the package, certificate, version, tag commit, and downloaded checksum. The published `pr-<number>-preview-<versionCode>` tags and prereleases identify the exact tested source and APK. Link the release, commit, test instructions, and any pending checks on the PR.

The repo owner sets up a GitHub Actions environment named `phone-preview` with a deployment branch rule allowing only `main` as a branch. Add `PHONE_PREVIEW_KEYSTORE_B64`, `PHONE_PREVIEW_KEYSTORE_PASSWORD`, and `PHONE_PREVIEW_KEY_PASSWORD` as environment secrets and `PHONE_PREVIEW_KEY_ALIAS` as an environment variable. Use the established key from secure storage. Keep it confined to that environment and keep the original private copy. If the repository plan cannot restrict the environment to `main`, use the manual publishing path below.

### Manual publishing

1. Pick the version and bump `versionCode` in [app/build.gradle.kts](../../app/build.gradle.kts) above the last build installed on the phone. Activity Logger's application ID is `io.github.twocoolchampion.activitylogger`. Build the signed `phoneTest` APK from the commit you will tag.

   ```sh
   ./gradlew :app:assemblePhoneTest :app:lintPhoneTest :app:testPhoneTestUnitTest
   ```

2. Use `apksigner verify --print-certs` on `app/build/outputs/apk/phoneTest/app-phoneTest.apk` and the previous phone release. The certificate SHA-256 must match for an in-place update. The established fingerprint is `c64d4713c22fd6c42e31afd109890f0f06e283a090c006216d1f7164862cf742`. Check the package and version code with `aapt2 dump badging`. Save the APK SHA-256 so the download can be matched to the tested file.
3. Push the exact source commit and tag. Publish a GitHub prerelease and attach the verified APK as an asset. Include the commit, version name, checksum, signing fingerprint, checks run, and phone test instructions in the release notes. Put `Android version code: <number>` on a line by itself in the release notes so automated previews respect the same version sequence. The filename should make the build easy to identify, for example `ActivityLogger-0.6.0-test.1.apk`.
4. Verify the tag resolves to the intended commit on GitHub. Check that the release is a published prerelease and the APK is present under **Assets**. Download the asset back and compare the checksum before sending the direct release link. A workspace-only APK, a Git tag, or a release draft is an intermediate result. If publishing is blocked, report the exact missing operation alongside the workspace build.

After the build and signature checks, you can publish from the repository root with the GitHub CLI. Set `activity_tag`, `activity_apk`, and `activity_notes` to the new tag, verified APK, and release-notes file. Run this from the tested commit on its feature branch.

```sh
git push -u origin "$(git branch --show-current)"
git tag "$activity_tag" HEAD
git push origin "refs/tags/$activity_tag"
gh release create "$activity_tag" --verify-tag --prerelease --latest=false \
  --notes-file "$activity_notes" "$activity_apk"
gh release view "$activity_tag" --json isDraft,isPrerelease,assets,url
```

For asset upload failures, check the release and its assets before retrying. GitHub serves uploads on `uploads.github.com`, which can have different connectivity from the API host. The minified `phoneTest` variant also reduces upload and phone download size. Check its checksum and signature as a separate build if it replaces an earlier workspace APK.

On the phone, sign in to [GitHub Releases](https://github.com/2coolchampion/activity-logger/releases), open the direct prerelease link, expand **Assets**, and open the APK. Choose the update path. If Android rejects the update, check the installed version code, package name, and signing certificate before changing the installation.

## Use phone tests to close the loop

Use the checks below to choose acceptance scenarios for an emulator or disposable test device. During owner review, give the owner a short way to experience the change and a question about how it works for them. Ask for device-specific verification when the behavior needs their phone and explain why. Record acceptance results and owner feedback in the PR.

| Change | Phone check |
| --- | --- |
| Recording | Start from the widget, lock the phone or switch apps, use **Stop & Save** from the notification, then play the result. Check offline capture and quick Undo when relevant. |
| Notes | Open the editor, write or edit text, leave and reopen it, and check the saved text. Check edit replay or formatting when those changed. |
| Upgrade or backup | Use a journal with disposable voice and text entries. Install over the previous signed build, then verify the journal. For restore, use an empty test install and a known generation. Check recordings, notes, their timestamps, and edit history. |
| Agent access | Share a disposable saved note. Use the intended agent client to list it by date and read the full text. Update the copy with **Share with agents** and verify the agent sees the updated text. Stop sharing and verify the copy is gone from future MCP reads. |
