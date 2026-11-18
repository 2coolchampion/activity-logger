# Android Activity Logger — Framework Feasibility Study and Decision

**Date:** 2026-11-17  
**Decision:** **Kotlin + Jetpack Compose (native Android)**  
**Authority:** User explicitly delegated the final technology choice after this study.  
**Confidence:** High in architectural fit; **no physical implementation verification yet**.  
**Scope:** Official-documentation analysis of feasibility and engineering risk. No code, test APK, benchmark, or Samsung device test has been conducted. **Subsequent user decision: skip upfront hardware validation and address device issues if/when they arise.**  
**Companion:** [MVP planning specification](android_activity_logger_mvp_planning_spec_2026-11-17.md), and [foundation planning PR #12](https://github.com/2coolchampion/ai-work-foundation/pull/12).

## 1. The decision

Choose **Kotlin, Jetpack Compose, Jetpack Glance, an Android microphone foreground service, Room/SQLite, app-private persistent audio files, and WorkManager-driven Google Drive backups via OAuth/Drive REST APIs** as the starting architecture.

**Why:** The most demanding features are Android-specific system interactions and lossless data preservation, not cross-platform UI reuse. Native Android offers direct integration and testability of service lifecycle, widget intent routing, foreground notification, local file persistence and scheduling. Both Kotlin and React Native/Expo are feasible; the decision is **relative complexity and risk**, not a categorical Expo limitation or proven performance advantage.

This is a **framework decision**. Following the study, the user explicitly removed upfront hardware-testing gates; software integrity checks for recording, backup, restore and migrations still matter.

## 2. Scope traced to user-approved requirements

- Android phone only, with Samsung as the primary physical test-device family; model and OS version unknown.
- Widget exposes **Record Voice** and **Write Note**. Voice starts following one user tap (permission permitting), and manual **Stop & Save** finalizes it.
- Recording continues while screen is locked or another app is used; clear persistent recording indicator and Stop & Save action.
- Text editor focuses keyboard; text **autosaves while typing**, and **Done closes**.
- Unified voice/text history, playback, local persistence, accurate timestamps.
- **10-second quick Undo**; **24-hour recoverable trash**.
- Phone holds primary working data; **Google Drive stores backups**, not live bidirectional sync. Dedicated user-visible backup folder; Wi-Fi incremental uploads, **Back up now**, backup health, versioned restorable generations, integrity-checked restoration, and verified pre-destructive-migration backup.
- No application-managed encryption for now; no speech transcription, event extraction, predictive insights, server backend or runtime AI-agent data access in the MVP.

## 3. Platform findings

| Scenario | Kotlin native | Expo / React Native | Implication |
|---|---|---|---|
| Android widget with separate actions | Jetpack Glance directly supports launch-Activity and other actions | `expo-widgets` supports Android, but isolated widget runtime, subset of UI, native rebuild/configuration | **Native lower integration uncertainty**, not exclusive capability |
| Widget tap starts capture | Direct intent to capture Activity, then start microphone foreground service with permissions and clear UI | Need Expo widget-to-app/recorder interaction, then background audio service | Native control is more direct for a single-tap cold start; **not yet tested** |
| Background microphone capture | Android microphone foreground service | `expo-audio` supports background recording and creates foreground service | **Both viable**. Android's service/permission restrictions apply regardless of UI framework |
| Phone lock and app switch | Service continues independently of Compose UI when correctly started | `expo-audio` documents continued recording in background | **Both viable**; Samsung-specific behavior remains unverified, and the user does not require upfront hardware validation |
| Interruption/crash file integrity | Direct file lifecycle control, but container finalization can still fail | Expo recording files need durable document directory, not default cache | Neither guarantees recovery without implementing and testing it |
| Text autosave, history, trash | Compose/Room/file storage | RN/SQLite/file storage | Both straightforward; durability must be checked |
| Google Drive incremental backup | WorkManager unique work, unmetered constraint, REST resumable upload | Expo BackgroundTask uses WorkManager with deferred task execution, single worker and JS task runtime | Native has fewer abstraction boundaries for fine-grained retries and backup state |
| Drive authentication and visible folder | OAuth with `drive.file` permission and app-created folder | OAuth/Drive REST is equally feasible | No framework lock-in; **scope and restore access after reinstall need validation** |
| Safe schema migrations | Room migration testing; specifically disallow destructive fallback | SQLite migration discipline and tests needed | Native Room tooling fits the no-data-loss requirement |
| Android-only need | No cross-platform abstraction | Cross-platform tools are a strength but unused here | Native preferred |
| UI development with AI coding agents | Standard Kotlin/Compose, more Android-specific knowledge required | Large React ecosystem; UI iteration may be faster | Expo has a real productivity advantage for UI-heavy work |
| Battery and cold-start performance | No measured result | No measured result | **Do not assert Kotlin has proven battery or latency advantage** |

### A. Widget and recording restrictions

Glance supports explicit `actionStartActivity` for launcher widgets. Android 12+ restricts using receivers/services as activity-launch trampolines. Android 14+ restricts creating microphone foreground services from the background due to while-in-use permissions, although app-widget interactions are listed among exemptions. The safest initial pattern is a direct visible capture Activity started from the widget, then initialize the foreground microphone service as permitted; it remains active during lock/switch. Avoid any false guarantee of capture before permission is granted.

**Docs:**
- https://developer.android.com/develop/ui/compose/glance/user-interaction
- https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start
- https://developer.android.com/about/versions/14/changes/fgs-types-required
- https://developer.android.com/about/versions/12/behavior-changes-12

### B. Expo's actual current capabilities

Expo Widgets now explicitly supports Android; widgets opt in through `enableAndroid`, run in a restricted isolated runtime, and require a development build rather than Expo Go. Expo Audio's `enableBackgroundRecording` adds an Android recording foreground service and persistent notification. The default audio recording location is **cache** unless configured to a persistent document directory. Expo BackgroundTask uses WorkManager, but schedules deferred work under OS control and routes JS background tasks through a shared worker.

The research **does not** conclude Expo is technically unsuitable. Kotlin wins because device-level capture reliability and resilience, not React UI speed, dominate the product.

**Docs:**
- https://docs.expo.dev/versions/latest/sdk/widgets/
- https://docs.expo.dev/versions/latest/sdk/audio/
- https://docs.expo.dev/versions/latest/sdk/background-task/

### C. Backups and schema migration

Use app-private persistent files for original recordings, **not cache**. App-specific files are removed on uninstall; Google Drive backup/restore is essential. WorkManager supports unmetered network constraints and jobs persistent through restarts, but is not an instant or exact-time execution guarantee. Google Drive's resumable upload protocol handles network interruption. Versioned manifests should reference completed, checksummed objects, then be committed last. Restoration must stage and validate an entire generation before activation.

**Critical agent rule:** Avoid Room's `fallbackToDestructiveMigration()` because the Android documentation confirms it can **permanently delete all rows** when a migration path is missing. Require explicit migration paths or fail safely; before any destructive change ensure a verified restore point is available. **Do not confuse a successful upload with a successfully restore-tested backup.**

Google recommends narrowly scoped access such as `drive.file`; the chosen visible backup folder should be created/owned by the app so that the app can list/retrieve its backup content after reinstall. Validate this in a clean-install OAuth test before relying on it.

**Docs:**
- https://developer.android.com/training/data-storage/app-specific
- https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work
- https://developer.android.com/develop/background-work/background-tasks/persistent
- https://developer.android.com/training/data-storage/room/migrating-db-versions
- https://developers.google.com/workspace/drive/api/guides/manage-uploads
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth

### D. Samsung test risk

Samsung documents sleeping and deep-sleeping app controls that can restrict background operations, including jobs and foreground services. This is **a device-configuration risk to test**, not proof that ordinary use will stop the recording. Do not ask the user to disable battery protections by default; first observe the normal behavior on their specific Galaxy and provide an actionable explanation only if restrictions actually interfere.

**Docs:**
- https://developer.samsung.com/mobile/app-management.html
- https://www.samsung.com/us/support/answer/ANS10002534/

## 4. Chosen high-level technology layout

```text
Android launcher (Samsung One UI)
    |  one tap
    v
Jetpack Glance widget
    |---- Voice ----> Minimal Compose capture Activity
    |                       |
    |                 microphone FGS
    |                 notification Stop & Save
    |                       |
    |                    Audio file
    |
    `---- Text -----> Focused Compose note editor
                            |
                     Incremental draft persistence
                            |
                          Room DB
                            |
                 Unified history / playback / trash
                            |
                     Backup coordinator
                  (WorkManager, unmetered)
                            |
             Google Drive REST + OAuth drive.file
              visible folder, versioned manifests
```

**Suggested component choices, not user preferences:** Room metadata and text + UUID stable IDs; internal files directory for original finalized audio; recorder output strategy tested for recoverability (container/codec choice uncommitted); Google Identity authorization plus Drive REST resumable uploads; WorkManager for network-constrained backup; Compose for UI; Jetpack Glance for widget; Android notifications/foreground services for recording.

## 5. Optional device troubleshooting checklist (not a development gate)

This checklist is available for **optional troubleshooting**, not a required preliminary project phase. The research stage does **not** claim these tests have passed.

| Test | How to exercise | Pass condition |
|---|---|---|
| Device baseline | Read model, Android/One UI version and normal battery settings | Record exact device and OS facts; no guesses |
| Mic permission | First widget capture with permission not granted | Correct permission handling; recording starts only when authorized |
| Cold launch | Tap widget after force-stopping activity/UI (not OS force-stop package) | Capture launches and clearly indicates recording success or failure |
| Long/short records | Several ~3s and ~3min recordings | Valid playable files; accurate start/end timestamp and duration |
| Lock screen | Start, then lock, talk, unlock | Capture continues; stop works and file survives |
| App switch | Start, switch apps, then stop from notification | Saved file is playable; no hidden dependence on activity remaining visible |
| Call/mic contention | Receive call / another microphone use | Preserve valid partial data when possible; explicit interrupted state |
| Unexpected termination | Kill process / trigger storage error in test build | Recover best effort; never claim a file was saved if invalid |
| Samsung battery policy | Repeat selected tests under default battery settings | No silent capture loss; document vendor-specific behavior |
| Text draft resilience | Type and background/terminate before Done | Most recently committed content remains; no duplicate entries |
| Undo / trash | Undo and restore at 10s/24h boundaries; restart app | Eligible logs recoverable; timestamps unchanged |
| Schema upgrade | Install new APK with migration over nonempty data | All existing logs survive; fail safely without unverified backup |
| Drive backup | Disconnect/reconnect Wi-Fi mid-upload | Retried, versioned backup becomes verifiably complete |
| Drive restore | Clean reinstall, authorize and select version | Audio playable and text/history complete; checksum failures rejected |
| Battery/latency | Observe app starts / recording service over realistic sessions | Document actual results; no unsupported performance promises |

**Updated delivery decision:** The user does not want an upfront physical-device feasibility gate. The table above remains a **nonblocking diagnostic checklist**, useful if bugs appear. Automated backup-integrity, restore and migration checks still guard against irreversible data loss; do not claim a real Samsung test occurred.

**Optional troubleshooting artifact:** test log with Samsung model/Android/One UI, APK build/commit, steps performed, outcomes, reproducible failures, and audio/metadata sample IDs (no private recording content in GitHub).

## 6. Exit criteria, risks and reversal rule

### What this study establishes

1. Both native Android and Expo document the core capability set.
2. Native Kotlin has the **best risk profile for this Android-only, OS-integrated capture/backup app**.
3. There is no need for a web backend or routine AI-agent runtime access.
4. Google Drive versioned backup is feasible at the API level; OAuth, restorable manifests and user-visible folders need an integration test.
5. Samsung background limits and Android microphone permission rules are real areas requiring on-device validation.

### What it does not establish

- Actual widget-to-recording latency, cold start reliability, audio interruption survivability, codec integrity, battery usage, Google account authorization, successful resumable upload, backup verification, restore-after-reinstall, or compatibility with the user's unknown Android version.
- That native code is always faster or more battery-efficient than Expo.
- That data is protected **before** the first completed and verified Google Drive backup.

### Reversal rule

Proceed with Kotlin + Compose by default. Reconsider **specific architecture components** if hardware evidence exposes a blocker. Reopen the **entire framework choice** only if a material Kotlin-specific obstacle outweighs the native lifecycle benefits; do not switch based on theoretical cross-platform convenience or unmeasured battery assumptions.

## 7. Next action for coding-agent orchestrator

First future implementation task: **build the native capture vertical slice directly**, using one Glance widget with Voice/Write Note actions, a Compose recorder screen, microphone permission handling, foreground microphone service with Stop & Save notification, and persistent local recording files. Do **not** require a separate Samsung physical-device spike or benchmarking gate. Use practical build/automated/emulator checks, then iterate on real issues as they appear. In parallel, define stable package name/signing and ban destructive migration fallback. Then implement text autosave/history/trash; Drive backup/restore with automated integrity and recovery checks; and safe upgrade protections.

This document **does not implement any code** or represent a tested Samsung prototype. Its device-testing table is optional guidance, **not** a user-required launch gate. Recording/storage/backup software correctness must still be verified to the extent feasible without hardware.
