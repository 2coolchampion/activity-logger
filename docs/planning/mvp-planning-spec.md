# Android Activity Logger — MVP Planning Specification

**Date:** 2026-11-17 (Europe/Zagreb)  
**Status:** Planning specification with **Kotlin + Jetpack Compose selected** after an official-documentation feasibility review on 2026-11-17. **No app implementation has begun. User has explicitly waived mandatory pre-implementation and pre-release Samsung hardware-validation gates; device bugs will be handled as they arise.**  
**Source of requirements:** The current ChatGPT app-planning conversation. Related foundation evaluation: [ai-work-foundation PR #12](https://github.com/2coolchampion/ai-work-foundation/pull/12).  
**Interpretation convention:** **Confirmed** = user explicitly agreed; **Proposed** = assistant engineering recommendation not yet approved; **Open** = requires an implementation choice or user preference; **Deferred** = intentionally outside MVP.

## 1. Product destination

Build an **Android-only, low-friction, voice-and-text personal logging application**. The user wants to record raw spoken observations and typed notes, accumulate an accurate long-term source dataset, and analyze it later. The initial app is a capture-and-preservation tool, **not** a voice-to-structured-event extractor or predictive habit tracker.

**Primary measure of success:** Capturing an ordinary thought or observation takes minimal intentional interaction and rarely fails or loses data.

### Confirmed boundaries

- Android phone only; no iOS, desktop app, or web app requirement. **Primary test phone: Samsung; exact model and Android version not yet identified.**
- AI coding agents will do much of the development; initial implementation must support safe iterative APK installation and automated validation of data safety. **No upfront Samsung hardware spike or device-specific sign-off is required**; fix observed device bugs iteratively.
- Raw audio and typed notes are first-class logs; **no MVP speech-to-text API, LLM processing, event extraction, or predicted suggestions**.
- One recording is one raw source log; it may later generate zero, one, or many structured events.
- Recording includes the actual time logged. Uncertain **event-occurrence** times (hour/day intervals) belong to **future extracted events**, not a reason to infer them from unprocessed audio today.
- The user anticipates later analysis and eventual AI-agent read/add operations, but **runtime agent access to recordings is explicitly deferred**.
- Phone storage remains the primary working copy. **Google Drive is the automatic backup destination**, *not* two-way sync.
- Dedicated **user-visible** Google Drive backup folder. Incremental backup over Wi-Fi; manual **Back up now**; last successful backup time and outstanding item count/status.
- Versioned backups, user-selectable restore on reinstall, integrity check before restoration, no silent overwrite of local recordings, no automatic pruning of old backups.
- A verified backup is required before **destructive** storage or database migrations.
- No application-level encryption required for now; this does not reduce the sensitivity of stored recordings.
- Home-screen access with separate **Record Voice** and **Write Note** actions.
- Voice: tap once to start recording immediately (after necessary first-run permissions), tap Stop & Save to finalize. Automatic save, easily reversible via Undo; clarification only if necessary (not semantic transcription).
- Text: direct editor with keyboard focused; **autosave while typing; Done closes the editor**. Empty drafts are discarded; voice and text appear in one chronological history.
- Background voice recording continues when the phone is locked or a different app is open, with a visible ongoing recording notification and Stop & Save action.
- **Undo and deletion:** show a **10-second** quick Undo option; deleted entries remain recoverable in trash for **24 hours**, then become eligible for permanent local deletion. The relationship to versioned backups must be made clear.

### Deferred, explicitly not MVP

- Automatic transcription; LLM-generated classifications; activity-duration estimation; parsing multiple activities out of one recording; prediction/ranking; recommendation widgets; device sensor inference.
- Runtime AI-agent APIs for listing, retrieving or creating personal logs; remote analysis.
- Cross-device bi-directional synchronization or an independent cloud backend.
- iOS, macOS, Windows, desktop analytics UI.

## 2. User journeys and acceptance criteria

### C1 — Home-screen voice capture (**confirmed intent**)

1. Home-screen widget (or pinned shortcut as optional variant) exposes **Record Voice**.
2. User taps. Minimal recording screen appears; microphone capture starts as soon as the OS grants the necessary permission and capture is ready. No intermediate confirmation, title prompt, or transcription dependency.
3. Recording status, elapsed time, and clear Stop & Save control are visible. Background recording remains active behind lock screen / app switch with a foreground-service recording notification.
4. User taps **Stop & Save** in the app or compatible notification. Finalized audio is stored on the device, indexed in the timeline, with stable ID and accurate recording timestamps.
5. A lightweight Saved + Undo affordance appears; no forced review before save.

**Acceptance:** In the common permission-granted path, capture requires one tap to begin and one to stop; airplane mode cannot prevent local save; every successful save leads to a playable file and visible history record. A failed start must report failure rather than falsely show "Recording."

### C2 — Home-screen text capture (**confirmed interaction behavior**)

1. Home-screen **Write Note** action opens a focused text editor with the keyboard visible.
2. User writes arbitrary text (no activity schema or categorization). **Autosave while typing** to durable local storage, without a separate Save requirement.
3. **Done closes the editor**; it does not serve as the only point at which data is saved. Any nonempty note remains in history. Empty drafts are discarded.
4. If the editor is backgrounded or terminated, the most recently persisted nonempty text is recoverable.

**Acceptance:** One tap opens a ready-to-type editor; editing a nonempty note persists changes during typing; closing via Done does not duplicate the note; process interruption should not discard already persisted text; ordinary notes never require a title/category or explicit Save. The debounce/batching implementation may be chosen for efficiency, provided it meets a tested durability target. No per-keystroke log entries.

### C3 — History and local playback (**confirmed intent**)

- One chronological list with distinct indicators for audio and text.
- Each audio entry shows recording time and duration and can be played.
- Each text entry shows content preview and opens for reading/editing.
- Entries can be deleted with reversible handling; editing support where applicable.
- No requirement to interpret a recording's contents for display.

**Acceptance:** An entry appears even before Google Drive backup completes; user can distinguish `saved locally` from `backed up`.

### C4 — Interruption and failure behavior (**proposed defaults**, except background recording accepted)

- Locking phone and changing apps should not stop an already-running recording.
- Incoming calls/audio focus loss or microphone revocation: stop capture safely and preserve any valid partial audio, marked **interrupted** rather than pretending it ended normally.
- Unexpected process death, battery loss, low storage: attempt recovery on next open. The recording may be unrecoverable depending on the codec/container and failure point; this is a tested best-effort target, **not a guarantee**.
- Playback, upload, and restore workflows must not delete the only local recording as side effects.
- Text editor drafts should be recoverable where practical.

**Acceptance:** Test phone call, app switch, screen lock, low storage, process force-stop, and power loss. Report what can and cannot be recovered.

### C5 — Undo and deletion (**confirmed timing and recoverability**)

- Save first; Undo is an **inverse action**, not a pre-save confirmation.
- After saving or removing a log, offer a **10-second quick Undo** affordance for immediate reversal of the most recent action.
- Deleted or undone logs go to **recoverable trash for 24 hours** before eligibility for permanent local deletion. Within that period, restoring them must not change their original capture timestamps.
- Avoid implementing quick Undo as irreversible deletion. Handle both audio files and text metadata consistently.
- Older versioned Google Drive backup generations may still contain deleted items; communicate this, and do not promise global erasure from immutable historical backups.
- **Open engineering details:** timing relative to app suspension/restart, actual cleanup scheduling, and whether a separately initiated permanent-delete action should bypass trash. These do not alter the accepted 10-second / 24-hour default.

**Acceptance:** Undo works during its 10-second availability window; entries remain recoverable within the 24-hour trash window; cleanup does not delete outside-the-window records; removing/restoring one record never damages unrelated audio or notes.

### C6 — Incremental Google Drive backup (**confirmed policy**)

1. User explicitly links a Google account and authorizes the minimum useful Drive scope.
2. App creates or identifies a **user-visible, dedicated backup folder**. Phone keeps the authoritative active copy.
3. Background backup detects finalized audio/text changes and uploads new or changed items on **unmetered network/Wi-Fi** using a retry-safe queue.
4. For each completed **backup generation**, upload required object files first, then publish a versioned manifest referencing exactly the successfully uploaded objects, plus checksums.
5. Show **last successfully committed backup**, pending files/changes, authentication/network errors, and a **Back up now** action. The manual action can show if Wi-Fi policy prevents immediate upload and should define whether the user can explicitly override it.
6. Preserve old backup generations; pruning is not automatic in MVP.

**Acceptance:** Failed partial upload never marks a generation complete. Reattempts cannot corrupt files or silently create logical duplicates. Going offline while recording does not block local saves. Successful backup health must reflect an actual committed restorable manifest, not simply a successful API request.

**Proposed format, not decided:** stable recording IDs; audio stored as files, not database BLOBs; portable manifest JSON with `format_version`, generation ID, creation time, item metadata, object paths, sizes and SHA-256 hashes. Prefer append-only/finalized audio objects; track changed notes and deletes in versioned manifests. Avoid making a raw database binary the **only** backup artifact: app migrations should not make old backups unreadable.

### C7 — Restore after reinstall or storage failure (**confirmed policy**)

1. When onboarding or reinstalling, offer **Restore from Google Drive**; also provide manual restore from settings.
2. Discover available backup generations and display dates, item counts and relevant completeness/check statuses.
3. User selects a generation. Download to isolated temporary storage, validate manifest version, checksums, lengths and required files; show understandable errors.
4. **Do not silently overwrite existing data.** If existing local logs are present, request explicit replacement/merge strategy; initially recommend a safe restore-to-empty-profile route.
5. Only after full validation, atomically/transactionally activate restored files and metadata, with a fallback if the app terminates mid-restore.
6. Do not automatically delete older Drive backup generations.

**Acceptance:** An automated restore test from a second clean install must recover audio playback, text contents, identifiers, order and counts. Invalid/corrupt backup does not overwrite good local data. App should report whether restored data is complete.

### C8 — Safe app upgrades (**confirmed safety requirement**)

- Keep application package ID/signature continuity for compatible in-place upgrades.
- Schema versions and migrations explicitly documented. Prefer additive, reversible migration paths.
- Require a successful, **verified backup** before a potentially destructive migration. If missing/offline, do not silently wipe the database. Offer a safe block or read-only fallback.
- Test migration and rollback/restore over representative **realistic existing datasets**, including old audio and text. Do not rely only on tests against empty database.
- Agent-generated builds must not silently trigger `drop-and-recreate` behavior on schema mismatch.

**Acceptance:** Repeated installation of compatible builds preserves existing logs. An intentionally destructive migration without verified backup is stopped with a clear message; a simulated failed migration leaves originals intact or recoverable.

## 3. Draft data contract (recommendation, not a final schema)

The canonical **MVP log** is a raw artifact, not an interpreted activity event. Possible fields:

```json
{
  "id": "stable-uuid",
  "kind": "audio",
  "created_at": "2026-11-17T12:30:00Z",
  "started_at": "2026-11-17T12:30:00Z",
  "ended_at": "2026-11-17T12:30:17Z",
  "zone_id_at_capture": "Europe/Zagreb",
  "duration_ms": 17000,
  "audio": {
    "relative_path": "recordings/stable-uuid.m4a",
    "mime_type": "audio/mp4",
    "byte_count": 33455,
    "sha256": "computed-at-finalization"
  },
  "text": null,
  "transcript": null,
  "state": "finalized",
  "source": "widget"
}
```

Text logs can use `kind: "text"`, store text content and `created_at`/`updated_at`, and omit audio-specific fields. The example is **illustrative**; timestamp and codec details must be accurate to the implementation. Store instants in UTC, while retaining timezone context for display and later human-time expressions. Record `recorded_at`/`created_at` consistently: one should not ambiguously mean both start and finalization.

For recording and logging, keep **three concepts distinct**:

1. **Record creation**: when the item is captured/written.
2. **Audio duration**: how many seconds the user recorded.
3. **Event occurrence** (future extraction): time a described activity may have happened, possibly an approximate hour/day range. This is *not* the audio duration and need not be inferred for MVP.

Use stable IDs and explicit lifecycle status (e.g., creating, recording, finalizing, finalized, interrupted, trash) so interrupted file writes and backup queues can be reconciled. Define whether a log can carry both audio and text later without making the initial form complicated. Future transcript/extracted-event tables should refer to source log IDs; originals remain unchanged.

## 4. Selected architectural boundaries (implementation pending)

```text
Home-screen widget / shortcuts
         |
         v
Quick Voice screen ----- Quick Text editor
         |                     |
         v                     v
Recording service      Draft persistence
         \                     /
          \                   /
           v                 v
            Log repository
              |         |
              v         v
        Local files   Local metadata index
              \         /
               v       v
           Backup coordinator
              |
         Google Drive
       visible folder, versions
```

A **recording service** is distinct from deferred background upload jobs. For the selected native approach, use Android components for the microphone foreground service and a Jetpack Glance widget that triggers a user-initiated capture path. A microphone foreground service must conform to Android permission / start restrictions; a widget interaction is one relevant user-initiated trigger, and any vendor-specific lifecycle bugs can be investigated later if they appear; physical-device validation is not a prerequisite. An upload worker should not capture audio. Google Drive backups require OAuth and an explicit minimal scope, not blanket access to the user's whole Drive.

The initial app should have **no server**, **no AI inference pipeline**, and **no agent tools**. Keep domain operations and storage interfaces clear enough for later agent APIs, but do not create unused remote endpoints. The foundation's accepted [shared-operations preference](https://github.com/2coolchampion/ai-work-foundation/blob/main/decisions/0003-shared-domain-operations.md) is project-adaptive; it does not compel MCP or Builder.

## 5. Framework assessment — native Kotlin vs React Native/Expo (decision recorded)

Ratings are **qualitative** and device behavior is unbenchmarked.

| Requirement | Kotlin + Jetpack Compose | React Native + Expo |
| --- | --- | --- |
| Android-only app; native lifecycle access | Direct, straightforward Android APIs | Supported; native runtime and config plugins |
| Home-screen widget | Jetpack Glance is official Android toolkit | `expo-widgets` documents Android support; special isolated widget runtime, custom native work may still be needed |
| Fast start from widget | Direct intent/activity/service handling | Feasible, but must verify cold-start and widget→recorder wiring |
| Background microphone | Direct microphone foreground service | `expo-audio` documents foreground-service background recording |
| Audio finalize and crash recovery | Fully controllable, platform limitations remain | Possible; may require native module/config and careful file persistence |
| Local index and audio | Room/SQLite + app-private files | Expo SQLite + durable app document storage |
| Wi-Fi incremental Drive backup | Native WorkManager + Drive REST/OAuth | Expo task/module APIs or custom native integration; test long/retryable uploads |
| Device profiling and native tests | First-class Android Studio/ADB/Compose tests | Android Studio/ADB possible; React Native/Expo test layer also present |
| Coding-agent familiarity | Mainstream Kotlin/Compose, Android-specific testing | Broad React/TypeScript ecosystem, easier ordinary UI generation |
| React Native cross-platform reuse | N/A | Advantage not currently needed |
| Battery benefit | Potentially lower runtime overhead; **no measured advantage yet** | Can be efficient; microphone and network strategy dominate |
| Build/update friction | APK builds and install | Dev builds; JS OTA convenience, native changes require rebuild |

**Selected framework (2026-11-17): Kotlin + Jetpack Compose, with Jetpack Glance for the widget.** The user explicitly delegated the final framework choice after a feasibility study. The decision is based on official documentation and the Android-only, system-integration-heavy requirements; it is **not** a claim that Kotlin has been physically tested or that Expo is incapable. See the accompanying [framework feasibility study](android_activity_logger_framework_feasibility_study_2026-11-17.md).

**Revised delivery policy (user-confirmed):** Do **not** block development or release on an upfront physical Samsung validation spike, battery benchmark, or device-specific sign-off. Build directly in the selected native stack, use emulator/automated checks when practical, and fix real-world compatibility or interruption bugs as they appear. This relaxes hardware validation only; **it does not waive non-destructive migration checks, recoverable local writes, backup consistency/integrity checks or restoration tests**. Do not claim Samsung-specific behavior is proven without testing it.

## 6. Resolved interaction choices and remaining planning items

**Newly confirmed on 2026-11-17:**

1. **Text:** autosave while typing; **Done closes**; empty draft discarded. No extra Save confirmation.
2. **Undo:** **10-second quick Undo** and **24-hour recoverable trash**. This applies to both recording and text logs. Historic Drive backup generations may still contain later-deleted records.
3. **Test hardware:** User owns a **Samsung Android phone**; exact model and OS version are unknown. **Device validation is optional rather than a development gate**. Discover version details later when diagnosing a reported issue.

**Small remaining planning items (not user questions yet):**

- If a Samsung-specific issue needs diagnosis later, inspect **Settings → About phone → Software information** or use **ADB device properties** (with consent). Do not ask for this information now or make it a prerequisite to progress. Optional emulator coverage can catch common issues sooner.
- Define and validate storage guarantees for incrementally autosaved text and the behavior of timers across app termination.
- Decide explicit mechanics for conflicts between local trash, irreversible deletion and **historical** Google Drive versions, without claiming that trash removal erases old backups.

Other engineering choices may be proposed by the orchestrator with documented tradeoffs: recording codec/bitrate, Drive OAuth and least-privilege scope, upload retry policy, backup generation retention, restore conflict handling, and whether "Back up now" overrides Wi-Fi-only restrictions. Ask the user only when choices materially affect the product.

## 7. Suggested agent development phases and evidence

**These are suggested task boundaries, not an implementation already performed. The user waived pre-build physical-device validation.**

1. **Specification lock:** Treat text autosave, Done, 10-second Undo and 24-hour trash as **confirmed**. Define capture/backup invariants and completion checks without waiting for Samsung model/OS details. Keep unresolved engineering choices labeled as proposals.
2. **Build the first native capture vertical slice directly:** Kotlin + Compose + Glance + microphone foreground service for widget launch, permissions, background recording, Stop & Save notification and persistent playable files. Use build checks, focused automated tests and emulator smoke tests where practical; **no mandatory Samsung spike or physical-device gate**. Handle device-specific problems from user feedback as they arise.
3. **Local capture vertical slice:** Finish voice/text capture, unified history, playback, quick deletion recovery and durable local storage. Tests cover cold launches, app switch, force-stop and empty/partial files.
4. **Backup/restore vertical slice:** Google OAuth, visible Drive folder, incremental uploads, versioned manifest, reliable retries, backup status, select-and-verify restore; automated corrupted-backup and offline cases.
5. **Safe upgrade/release gate:** Stable app identity/signing, migration fixtures, pre-destructive-backup guard, reproducible APK release process and restoring on a clean install. Agent handoff uses validation artifacts, not "build succeeded" as the only gate.
6. **Later separate exploration:** bulk transcription/extraction, fuzzy event occurrence, prediction, and explicit agent access only when requested.

**Minimum evidence package per completed phase:** changed files/commit; applicable automated checks and their outcomes; relevant logs without personal recording contents; known limits; evidence of backup consistency and restoration when in scope; and what remains untested. Samsung hardware evidence is **optional** and must never be invented.

## 8. Sources and provenance

### App conversation

Direct user-confirmed preferences were recorded during this ChatGPT discussion and summarized in the existing [foundation handoff PR #12](https://github.com/2coolchampion/ai-work-foundation/pull/12). This document does not reproduce full personal chat contents. The foundation repository's [AGENTS.md](https://github.com/2coolchampion/ai-work-foundation/blob/main/AGENTS.md) and [decision 0003](https://github.com/2coolchampion/ai-work-foundation/blob/main/decisions/0003-shared-domain-operations.md) are workflow and architectural preferences, not app implementation specifications.

### Official technical documentation consulted on 2026-11-17

- Android, [microphone foreground service types](https://developer.android.com/about/versions/14/changes/fgs-types-required) and [background-start / while-in-use restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start).
- Android, [Glance interactions](https://developer.android.com/develop/ui/compose/glance/user-interaction), [WorkManager work constraints](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work), [Room database testing](https://developer.android.com/training/data-storage/room/testing-db), and [database migration warning](https://developer.android.com/training/data-storage/room/migrating-db-versions).
- Expo, [widgets including Android support](https://docs.expo.dev/versions/latest/sdk/widgets/), [audio / background recording](https://docs.expo.dev/versions/latest/sdk/audio/), and [background tasks](https://docs.expo.dev/versions/latest/sdk/background-task/).
- Google Drive API, [visible files/folders](https://developers.google.com/workspace/drive/api/guides/about-files), [folder creation](https://developers.google.com/workspace/drive/api/guides/folder), [OAuth scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), [resumable uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads).
- Android [Auto Backup limitation](https://developer.android.com/identity/data/autobackup): ordinary Auto Backup has a 25 MB per-app quota and is not an adequate sole backup for a growing audio archive.
- Samsung, [background and sleeping app limitations](https://developer.samsung.com/mobile/app-management.html) and [battery settings](https://www.samsung.com/us/support/answer/ANS10002534/).

**Limits:** No app code created, no changes to foundation-wide accepted guidance, no Android device or Google OAuth credential tested, no battery benchmark, no successful backup/restore observed. **The Kotlin + Compose stack is selected by documented feasibility, not physical proof.** The user has chosen not to require upfront Samsung device validation; hardware performance and interruption handling will be investigated only when useful or when issues arise.
