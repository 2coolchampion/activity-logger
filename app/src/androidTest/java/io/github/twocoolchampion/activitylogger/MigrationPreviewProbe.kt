package io.github.twocoolchampion.activitylogger

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Instrumentation
import android.content.Intent
import android.net.ConnectivityManager
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

internal class MigrationPreviewProbe(private val instrumentation: Instrumentation, private val requireOffline: Boolean) {
    private val context = instrumentation.targetContext
    private val automation = instrumentation.uiAutomation

    fun seededCheckpoint() {
        val launcher = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val monitor = instrumentation.addMonitor(FixtureMigrationActivity::class.java.name, null, false)
        try {
            openMenu("Local migration preview")
            click("Open seeded journal")
            val activity = instrumentation.waitForMonitorWithTimeout(monitor, 30_000) as? FixtureMigrationActivity
                ?: error("The fixture menu did not open a journal")
            try {
                val journal = checkNotNull(activity.migrationFixture)
                node("Seeded fixture journal")
                assertOffline()
                createPreview()
                val original = preview(journal)
                check(original.notes == listOf(MigrationFixture.cleared, MigrationFixture.formatted))
                click("View preview")
                node("Verified text preview")
                click("Close preview details")
                val edited = MigrationFixture.FORMATTED_TEXT + "!"
                setEditorText(MigrationFixture.FORMATTED_TEXT, edited)
                editorText(edited)
                node("Verified checkpoint ${original.checkpointId.take(12)} · 2 saved notes")
                check(preview(journal) == original)
                click("Back")
                noteCard(edited)
                check(journal.history.getNote(MigrationFixture.FORMATTED_ID)?.text == edited)
                check(preview(journal) == original)
                click("Fresh preview")
                node("A refreshed checkpoint") { it.text?.startsWith("Verified checkpoint") == true &&
                    !it.text.contains(original.checkpointId.take(12)) }
                val refreshed = preview(journal)
                check(refreshed.notes.single { it.log.id == MigrationFixture.FORMATTED_ID }.log.text == edited)
                check(refreshed.notes.first() == MigrationFixture.cleared)

                val beforeFailure = sourceState(journal)
                click("View preview")
                click("Test missing note")
                node("Missing note verification failure") { it.text?.startsWith("Verification failed.") == true }
                check(sourceState(journal) == beforeFailure)
                discard(journal)
                check(sourceState(journal) == beforeFailure)
                openEditor(edited)
                click("Back")
                play(journal)

                openMenu("Trash")
                node(MigrationFixture.TRASHED_TEXT) { it.text?.contains(MigrationFixture.TRASHED_TEXT) == true }
                click("Restore")
                node("No logs in Trash.")
                check(journal.history.getNote(MigrationFixture.TRASHED_ID)?.trashedAtMillis == null)
                click("Back")
                createPreview()
                check(preview(journal).notes.map { it.log.id }.toSet() ==
                    setOf(MigrationFixture.CLEARED_ID, MigrationFixture.FORMATTED_ID, MigrationFixture.TRASHED_ID))
            } finally {
                instrumentation.runOnMainSync { activity.finish() }
            }
        } finally {
            instrumentation.removeMonitor(monitor)
            instrumentation.runOnMainSync { launcher.finish() }
        }
    }

    fun restoreV1() = inEmptyJournal { journal ->
        openBackups()
        restore("Fixture v1")
        node("Restored and verified 2 logs.")
        click("Back")
        createPreview()
        val note = preview(journal).notes.single()
        check(note == MigrationFixture.legacy)
        val replay = NoteReplay(note.changes)
        check(replay.seek(0).text == "Café 🌱\n一")
        val initial = sourceState(journal)
        discard(journal)
        check(sourceState(journal) == initial)
        play(journal)
    }

    fun restoreV2() = inEmptyJournal { journal ->
        openBackups()
        restore("Fixture v2")
        node("Restored and verified 3 logs.")
        click("Back")
        createPreview()
        val preview = preview(journal)
        check(preview.notes == listOf(MigrationFixture.cleared, MigrationFixture.formatted))
        val replay = NoteReplay(preview.notes.last().changes)
        check(replay.seek(300).text == "🌱 e\u0301\n")
        check(replay.seek(replay.durationMillis).text == "🌱 e\u0301\n雪")
        check(NoteFormatting.decode(preview.notes.last().log.formatJson, preview.notes.last().log.text) ==
            listOf(StyleRun(NoteStyle.BOLD, 0, 2), StyleRun(NoteStyle.ITALIC, 3, 5)))
        val initial = sourceState(journal)
        discard(journal)
        check(sourceState(journal) == initial)
        play(journal)
    }

    fun damagedBackups() = inEmptyJournal { journal ->
        openBackups()
        for (generation in listOf("Fixture missing object", "Fixture corrupt object")) {
            restore(generation)
            node("Missing or changed object") { it.text?.startsWith("A log file is missing or changed.") == true }
            check(journal.history.journalSnapshot().isEmpty())
            check(!journal.history.audioFile(MigrationFixture.VOICE_ID).exists())
            journal.history.restoreEligibility().requireEmpty()
        }
        restore("Fixture v1")
        node("Restored and verified 2 logs.")
        click("Back")
        createPreview()
        check(preview(journal).notes.single() == MigrationFixture.legacy)
    }

    fun journalPopulatedDuringRestore() = inEmptyJournal { journal ->
        openBackups()
        val written = AtomicBoolean(false)
        val incoming = NoteEditor("fixture-arrived", "Saved during fixture download", 1_764_000_010_000L, "UTC", draft = false)
        journal.beforeFixtureDownload = {
            if (written.compareAndSet(false, true)) {
                check(journal.history.saveNote(incoming, done = true, atMillis = 1_764_000_010_100L))
            }
        }
        try {
            restore("Fixture v2")
            node("Local journal blocks restore")
            check(written.get())
            val journalEntry = journal.history.journalSnapshot().single() as TextLog
            check(journalEntry.id == incoming.id && journalEntry.text == incoming.text)
            check(journalEntry.startedAtMillis == incoming.startedAtMillis)
            check(journalEntry.updatedAtMillis == 1_764_000_010_100L)
            check(!journal.history.audioFile(MigrationFixture.VOICE_ID).exists())
            click("Close")
            click("Back")
            createPreview()
            check(preview(journal).notes.single().log == journalEntry)
            discard(journal)
            check(journal.history.getNote(incoming.id) == journalEntry)
        } finally {
            journal.beforeFixtureDownload = null
        }
    }

    fun runDriveRecovery(phase: String, args: Bundle) {
        val root = File(context.noBackupFilesDir, MigrationFixtureJournal.RECOVERY_DIRECTORY)
        val join = phase == "join-and-inspect"
        require(join || phase == "reopen-and-copy")
        val priorFile = File(root, "older-local-copy/activity-logger.db")
        val originalPriorHash = File(root, "proof-older-copy-sha256")
        if (join) {
            check(root.deleteRecursively())
            trustFixtureCertificate(Base64.decode(args.getString("fixture_cert"), Base64.DEFAULT))
        } else {
            check(priorFile.isFile && originalPriorHash.readText() == priorFile.backupSha256()) {
                "The original SQLite copy must survive before the fixture can reopen."
            }
        }
        val launcher = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val monitor = instrumentation.addMonitor(FixtureMigrationActivity::class.java.name, null, false)
        try {
            openMenu("Local migration preview")
            click("Open enrolled recovery journal")
            val activity = instrumentation.waitForMonitorWithTimeout(monitor, 30_000) as? FixtureMigrationActivity
                ?: error("The fixture menu did not open the enrolled journal")
            try {
                val journal = activity.migrationFixture
                if (join) {
                    node("Join activated fixture")
                    setText(node("fixture origin") { it.isEditable && !it.isPassword }, args.getString("fixture_origin")!!)
                    setText(node("fixture reader") { it.isEditable && it.isPassword }, args.getString("fixture_key")!!)
                    click("Join fixture journal")
                }
                node("Enrolled fixture journal")
                val acceptedText = MigrationFixture.FORMATTED_TEXT + " after snapshot"
                val before = checkNotNull(journal.history.enrolledFixtureCheckpoint())
                val expectedCursor = args.getString("fixture_cursor")
                check(if (join) before.cursor != expectedCursor else before.cursor == expectedCursor)
                check(before.accepted.getValue(MigrationFixture.FORMATTED_ID).text == acceptedText)
                check(before.accepted.getValue(MigrationFixture.CLEARED_ID).text.isEmpty())
                check(before.retired == setOf(MigrationFixture.STAGING_DELETE_ID))
                check(journal.history.getNote(MigrationFixture.STAGING_DELETE_ID) == null)
                check(journal.history.getNote(MigrationFixture.PRE_SYNC_ID) == null)
                val cloudNote = before.accepted.getValue(MigrationFixture.FORMATTED_ID)
                check(cloudNote.zoneId == MigrationFixture.ZONE && cloudNote.startedAtMillis == MigrationFixture.CREATED)
                check(cloudNote.formatJson == MigrationFixture.STYLES)
                check(journal.history.noteChanges(cloudNote.id).any { it.inserted == " after snapshot" })

                val prior = VoiceHistory(MigrationFixtureContext(context, File(root, "older-local-copy")))
                try {
                    check(prior.getNote(MigrationFixture.FORMATTED_ID)?.text == MigrationFixture.OLDER_LOCAL_TEXT)
                    check(prior.getNote(MigrationFixture.PRE_SYNC_ID) == null)
                } finally {
                    prior.close()
                }
                if (join) originalPriorHash.writeText(priorFile.backupSha256())

                val pendingText = "$acceptedText · unsent local edit"
                if (join) {
                    check(journal.history.enrolledFixturePendingCount() == 0)
                    setEditorText(acceptedText, pendingText)
                    editorText(pendingText)
                    click("Back")
                }
                noteCard(pendingText)
                val pending = checkNotNull(journal.history.getNote(cloudNote.id))
                check(pending.text == pendingText && !pending.draft && journal.history.enrolledFixturePendingCount() == 1)

                val beforeInspection = journal.history.journalSnapshot()
                val v2 = journal.generations().single { it.folderId == "fixture-recovery" }
                if (!join) journal.beforeFixtureDownload = { error("Reopened recovery must use the saved generation.") }
                val inspected = try {
                    openBackups()
                    click("Fixture recovery v2") { it.text?.endsWith(" · Fixture recovery v2") == true }
                    node("Verified backup recovery")
                    journal.inspectRecovery(v2).associateBy { it.original.id }
                } finally {
                    journal.beforeFixtureDownload = null
                }
                check(inspected.getValue(cloudNote.id).accepted == cloudNote)
                check(inspected.getValue(cloudNote.id).history == MigrationFixture.formatted.changes)
                check((inspected.getValue(cloudNote.id).original as TextLog).formatJson == MigrationFixture.STYLES)
                check((inspected.getValue(MigrationFixture.CLEARED_ID).original as TextLog).text.isEmpty())
                check(inspected.getValue(MigrationFixture.STAGING_DELETE_ID).state == RecoveryDisposition.RETIRED)
                val purged = inspected.getValue(MigrationFixture.PRE_SYNC_ID)
                check(purged.state == RecoveryDisposition.UNVERIFIED)
                check((purged.original as TextLog).text == MigrationFixture.PRE_SYNC_TEXT)
                val long = inspected.getValue(MigrationFixture.LONG_RECOVERY_ID)
                check(long.history.size == EDITS_PER_CHUNK + 1)
                check(long.history.last().offset == EDITS_PER_CHUNK * "雪🌱".length)
                check(long.history.last().groupId == EDITS_PER_CHUNK + 1)
                val recording = inspected.getValue(MigrationFixture.VOICE_ID)
                val voice = recording.original as VoiceLog
                check(voice.startedAtMillis == MigrationFixture.CREATED)
                check(voice.zoneId == MigrationFixture.ZONE && voice.durationMillis == 500L)
                verifyRestoredRecording(checkNotNull(recording.audio))
                val legacy = journal.generations().single { it.folderId == "fixture-v1" }
                val legacyEntry = journal.inspectRecovery(legacy).single { it.original.id == MigrationFixture.LEGACY_ID }
                check(legacyEntry.original == MigrationFixture.legacy.log)
                check(legacyEntry.history == MigrationFixture.legacy.changes)
                if (!join) {
                    for (folder in listOf("fixture-missing", "fixture-corrupt")) {
                        val damaged = journal.generations().single { it.folderId == folder }
                        check(runCatching { journal.inspectRecovery(damaged) }.isFailure)
                    }
                    check(journal.inspectRecovery(v2).associateBy { it.original.id } == inspected)
                }

                val entriesBeforeCopy = journal.history.journalSnapshot()
                check(entriesBeforeCopy == beforeInspection)
                check(journal.history.enrolledFixtureCheckpoint() == before)
                check(journal.history.enrolledFixturePendingCount() == 1)
                if (!join) {
                    scrollRecoveryTo("View accepted note")
                    click("View accepted note")
                    node("Accepted note at the joined checkpoint")
                    node(acceptedText, activeWindowOnly = true)
                    click("Close accepted note")
                    scrollRecoveryTo("Copy deleted note to a new note")
                    click("Copy deleted note to a new note")
                    editorText(MigrationFixture.STAGING_DELETE_TEXT)
                    click("Back")
                    noteCard(MigrationFixture.STAGING_DELETE_TEXT)
                    val copied = (journal.history.journalSnapshot() - entriesBeforeCopy.toSet()).single() as TextLog
                    check(copied.text == MigrationFixture.STAGING_DELETE_TEXT && !copied.draft)
                    check(copied.id != MigrationFixture.STAGING_DELETE_ID && copied.startedAtMillis > MigrationFixture.CREATED)
                    check(journal.history.noteChanges(copied.id).single().inserted == copied.text)
                    check(journal.history.getNote(MigrationFixture.STAGING_DELETE_ID) == null)
                    check(journal.history.getNote(MigrationFixture.PRE_SYNC_ID) == null)
                    check(journal.history.getNote(cloudNote.id) == pending)
                    check(journal.history.enrolledFixtureCheckpoint() == before)
                    check(journal.history.enrolledFixturePendingCount() == 2)
                }
            } finally {
                instrumentation.runOnMainSync { activity.finish() }
            }
        } finally {
            instrumentation.removeMonitor(monitor)
            instrumentation.runOnMainSync { launcher.finish() }
        }
    }

    private fun scrollRecoveryTo(label: String) {
        instrumentation.waitForIdleSync()
        val screen = context.resources.displayMetrics
        val x = screen.widthPixels / 2
        val upper = screen.heightPixels * 2 / 5
        val lower = screen.heightPixels * 4 / 5
        fun search(start: Int, end: Int): Boolean {
            repeat(12) {
                val root = automation.rootInActiveWindow
                if (root != null && find(root) { describes(it, label) } != null) return true
                if (root == null || find(root) { describes(it, "Close accepted note") } != null) {
                    SystemClock.sleep(250)
                } else {
                    ParcelFileDescriptor.AutoCloseInputStream(
                        automation.executeShellCommand("input swipe $x $start $x $end 350"),
                    ).use { it.readBytes() }
                    SystemClock.sleep(200)
                }
            }
            return false
        }
        check(search(lower, upper) || search(upper, lower)) {
            val visible = mutableListOf<String>()
            automation.rootInActiveWindow?.let { root ->
                find(root) { node ->
                    if (!node.isEditable && !node.isPassword && visible.size < 12) {
                        node.text?.let { visible.add(it.toString().take(60)) }
                    }
                    false
                }
            }
            "Could not reach $label in the backup recovery list. Visible labels: $visible"
        }
    }

    fun runStaging(phase: String, args: Bundle) {
        trustFixtureCertificate(Base64.decode(args.getString("fixture_cert"), Base64.DEFAULT))
        if (phase == "stage-interrupt-before-commit") {
            check(File(context.noBackupFilesDir, MigrationFixtureJournal.STAGING_DIRECTORY).deleteRecursively())
        }
        withStagingJournal { journal ->
            val stage = checkNotNull(journal.history.migrationStage)
            when (phase) {
                "device-removal-stage" -> {
                    createPreview()
                    click("Start private upload")
                    node("Connect private staging fixture")
                    setText(node("fixture origin field") { it.isEditable && !it.isPassword }, args.getString("fixture_origin")!!)
                    setText(node("staging key field") { it.isEditable && it.isPassword }, args.getString("fixture_key")!!)
                    click("Upload verified text")
                    node("verified private stage") { it.text?.startsWith("Verified private stage · checkpoint ") == true }
                    confirmActivation()
                    node("Sync active")
                }
                "device-removal-queue-offline" -> {
                    assertOffline()
                    saveNewNote(checkNotNull(args.getString("old_queued_note")))
                    node("Sync active · saves pending")
                    check(stage.status()?.pending == true)
                }
                "device-removal-drain" -> {
                    noteCard(checkNotNull(args.getString("old_queued_note")))
                    node("Sync active")
                    check(stage.status()?.pending == false)
                }
                "device-removal-old-learns" -> {
                    noteCard(MigrationFixture.FORMATTED_TEXT)
                    noteCard(checkNotNull(args.getString("old_queued_note")))
                    if (args.getString("queued_before_removal") == "synced") {
                        saveNewNote(checkNotNull(args.getString("old_rejected_note")))
                    }
                    node("Cloud access was removed. Notes stay on this device.")
                    check(stage.status()?.stopping == MigrationStageStop.DEVICE_REMOVED)
                    check(stage.status()?.pending == true)
                }
                "device-removal-old-reopen-offline" -> {
                    assertOffline()
                    node("Cloud access was removed. Notes stay on this device.")
                    noteCard(MigrationFixture.FORMATTED_TEXT)
                    noteCard(checkNotNull(args.getString("old_queued_note")))
                    if (args.getString("queued_before_removal") == "synced") {
                        noteCard(checkNotNull(args.getString("old_rejected_note")))
                    }
                    val batches = stage.status()?.batches
                    saveNewNote(checkNotNull(args.getString("old_local_note")))
                    check(stage.status()?.batches == batches)
                }
                "stage-interrupt-before-commit" -> {
                    createPreview()
                    val ids = preview(journal).notes.map { it.log.id }
                    check(ids == listOf(MigrationFixture.CLEARED_ID, MigrationFixture.LEGACY_ID,
                        MigrationFixture.STAGING_DELETE_ID, MigrationFixture.FORMATTED_ID))
                    check(preview(journal).notes[1] == MigrationFixture.legacy)
                    click("Start private upload")
                    node("Connect private staging fixture")
                    setText(node("fixture origin field") { it.isEditable && !it.isPassword }, args.getString("fixture_origin")!!)
                    setText(node("staging key field") { it.isEditable && it.isPassword }, args.getString("fixture_key")!!)
                    click("Upload verified text")
                    awaitUploadFailure()
                    check(stage.status()?.batches == 0L && stage.status()?.pending == true)
                }
                "stage-lost-reply-and-edit" -> {
                    click("Resume private upload")
                    awaitUploadFailure()
                    check(stage.status()?.batches == 0L)
                    val removable = noteCard(MigrationFixture.STAGING_DELETE_TEXT)
                    check(removable.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK))
                    click("Move to Trash")
                    val trashDeadline = SystemClock.uptimeMillis() + 20_000L
                    while (journal.history.getNote(MigrationFixture.STAGING_DELETE_ID)?.trashedAtMillis == null &&
                        SystemClock.uptimeMillis() < trashDeadline) {
                        SystemClock.sleep(120L)
                    }
                    check(journal.history.getNote(MigrationFixture.STAGING_DELETE_ID)?.trashedAtMillis != null) {
                        "Move to Trash did not persist the staging note deletion"
                    }

                    setEditorText(MigrationFixture.FORMATTED_TEXT, editedDuringStaging)
                    editorText(editedDuringStaging)
                    click("Back")
                    noteCard(editedDuringStaging)
                    val contentSave = checkNotNull(journal.history.getNote(MigrationFixture.FORMATTED_ID))
                    check(contentSave.text == editedDuringStaging)
                    check(NoteFormatting.decode(contentSave.formatJson, contentSave.text).none { it.style == NoteStyle.UNDERLINE })

                    val editor = openEditor(editedDuringStaging)
                    check(editor.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
                        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, 2)
                    }))
                    click("Underline")
                    click("Back")
                    noteCard(editedDuringStaging)
                    click("Add text note")
                    setText(editorText(""), createdDuringStaging)
                    editorText(createdDuringStaging)
                    click("Back")
                    noteCard(createdDuringStaging)
                    assertLaterLocalState(journal)
                    check(stage.status()?.batches == 0L && stage.status()?.pending == true)
                }
                "stage-reopen-offline" -> {
                    assertOffline()
                    node("Resume private upload")
                    assertLaterLocalState(journal)
                    check(stage.status()?.batches == 0L && stage.status()?.pending == true)
                }
                "stage-resume-and-verify" -> {
                    click("Resume private upload")
                    node("verified private stage") { it.text?.startsWith("Verified private stage · checkpoint ") == true }
                    check(stage.status()?.manifest == journal.history.stagedMigrationCheckpoint()?.manifest)
                    check(stage.status()?.pending == false)
                    assertLaterLocalState(journal)
                }
                "stage-reject-changed-data" -> {
                    val status = checkNotNull(stage.status())
                    click(if (status.manifest == null) "Resume private upload" else "Verify private stage")
                    awaitUploadFailure()
                    check(stage.status()?.manifest == null)
                    assertLaterLocalState(journal)
                }
                "stage-activation-reject" -> {
                    click("Activate sync")
                    node("Activate sync?")
                    click("Cancel")
                    check(stage.status()?.activation == null)
                    confirmActivation()
                    awaitUploadFailure()
                    node("activation mismatch") { it.text?.contains("differs from the verified checkpoint") == true }
                    check(stage.status()?.manifest == null && stage.status()?.activation == null)
                    assertLaterLocalState(journal)
                }
                "stage-activation-lost" -> {
                    confirmActivation()
                    awaitSyncFailure()
                    node("Activation pending · saved on this device")
                    check(stage.status()?.activation?.cursor == null)
                    setEditorText(editedDuringStaging, editedAfterActivation)
                    editorText(editedAfterActivation)
                    click("Back")
                    noteCard(editedAfterActivation)
                    assertQueuedActivationEdit(journal)
                    check(stage.status()?.pending == true)
                }
                "stage-activation-reopen-pending" -> {
                    awaitSyncFailure()
                    node("Activation pending · saved on this device")
                    assertQueuedActivationEdit(journal)
                    val status = checkNotNull(stage.status())
                    check(status.pending && checkNotNull(status.activation).cursor == null)
                }
                "stage-activation-reconcile" -> {
                    awaitSyncFailure()
                    node("Sync active · saves pending")
                    assertQueuedActivationEdit(journal)
                    val status = checkNotNull(stage.status())
                    check(status.pending && status.activation?.cursor != null)
                }
                "stage-activation-drain" -> {
                    node("Sync active")
                    assertQueuedActivationEdit(journal)
                    val status = checkNotNull(stage.status())
                    check(!status.pending && status.activation?.cursor != null)
                }
                "stage-pause-and-edit" -> {
                    val original = checkNotNull(stage.pendingBatch())
                    click("Pause private upload")
                    node("Private upload paused · saved on this device")
                    saveEditorText(MigrationFixture.FORMATTED_TEXT, editedDuringStaging)
                    check(stage.pendingBatch() == original)
                    check(stage.status()?.stopping == MigrationStageStop.PAUSED)
                }
                "stage-reopen-paused" -> {
                    node("Private upload paused · saved on this device")
                    noteCard(editedDuringStaging)
                    check(stage.status()?.stopping == MigrationStageStop.PAUSED)
                    check(stage.nextBatch() == null && stage.pendingBatch() != null)
                }
                "stage-resume-paused" -> {
                    click("Resume private upload")
                    node("verified stage after pause") { it.text?.startsWith("Verified private stage") == true }
                    noteCard(editedDuringStaging)
                    check(stage.status()?.stopping == null && stage.status()?.pending == false)
                }
                "stage-cancel-lost" -> {
                    click("Cancel private upload")
                    node("Cancel private upload?")
                    click("Confirm cancellation")
                    node("Cancellation pending · saved on this device")
                    awaitUploadFailure()
                    saveEditorText(editedDuringStaging, editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.CANCEL_PENDING)
                }
                "stage-cancel-pending-reopen" -> {
                    node("Cancellation pending · saved on this device")
                    awaitUploadFailure()
                    noteCard(editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.CANCEL_PENDING)
                }
                "stage-cancel-complete" -> {
                    node("Private upload cancelled")
                    noteCard(editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.CANCELLED)
                    assertDriveGenerations(journal)
                }
                "stage-new-activation-after-cancel" -> {
                    createPreview()
                    click("Start private upload")
                    node("Connect private staging fixture")
                    setText(node("fixture origin field") { it.isEditable && !it.isPassword }, args.getString("fixture_origin")!!)
                    setText(node("staging key field") { it.isEditable && it.isPassword }, args.getString("fixture_key")!!)
                    click("Upload verified text")
                    node("verified stage after cancellation") { it.text?.startsWith("Verified private stage") == true }
                    confirmActivation()
                    node("Sync active")
                }
                "stage-rollback-fences-uncommitted" -> {
                    saveEditorText(editedWhileStopping, heldRollbackEdit)
                    node("Sync active · saves pending")
                    click("Return to local use")
                    node("Return to local use?")
                    click("Confirm return to local use")
                    node("Returned to local use")
                    noteCard(heldRollbackEdit)
                    check(stage.status()?.stopping == MigrationStageStop.ROLLED_BACK)
                    check(stage.pendingBatch() != null && stage.status()?.pending == true)
                }
                "stage-rollback-recovery" -> {
                    journal.history.restore(MigrationFixture.STAGING_DELETE_ID, System.currentTimeMillis())
                    node("Recover unsynced text")
                    check(stage.recoveredEdits() == listOf(MigrationFixture.STAGING_DELETE_TEXT))
                }
                "stage-rollback-lost" -> {
                    saveEditorText(editedAfterActivation, editedBeforeRollback)
                    awaitSyncFailure()
                    check(stage.pendingBatch() != null)
                    click("Return to local use")
                    node("Return to local use?")
                    click("Confirm return to local use")
                    node("Rollback pending · saved on this device")
                    awaitSyncFailure()
                    saveEditorText(editedBeforeRollback, editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.ROLLBACK_PENDING)
                    check(stage.recoveredEdits() == listOf(MigrationFixture.STAGING_DELETE_TEXT))
                }
                "stage-rollback-pending-reopen" -> {
                    node("Rollback pending · saved on this device")
                    awaitSyncFailure()
                    noteCard(editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.ROLLBACK_PENDING)
                    check(stage.pendingBatch() != null)
                }
                "stage-rollback-complete" -> {
                    node("Returned to local use")
                    noteCard(editedWhileStopping)
                    check(stage.status()?.stopping == MigrationStageStop.ROLLED_BACK)
                    check(stage.pendingBatch() == null && stage.status()?.pending == true)
                    click("Recover unsynced text")
                    node(MigrationFixture.STAGING_DELETE_TEXT)
                    click("Close")
                    saveEditorText(editedWhileStopping, editedWhileStopping + " and after rollback")
                    assertDriveGenerations(journal)
                }
                else -> error("Unknown staging fixture phase")
            }
        }
        if (phase == "stage-rollback-complete") restoreV1()
    }

    private fun withStagingJournal(action: (MigrationFixtureJournal) -> Unit) {
        val launcher = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val monitor = instrumentation.addMonitor(FixtureMigrationActivity::class.java.name, null, false)
        try {
            openMenu("Local migration preview")
            click("Open staged upload journal")
            val activity = instrumentation.waitForMonitorWithTimeout(monitor, 30_000) as? FixtureMigrationActivity
                ?: error("The fixture menu did not open the staged upload journal")
            try {
                node("Staged upload fixture journal")
                action(checkNotNull(activity.migrationFixture))
            } finally {
                instrumentation.runOnMainSync { activity.finish() }
            }
        } finally {
            instrumentation.removeMonitor(monitor)
            instrumentation.runOnMainSync { launcher.finish() }
        }
    }

    private fun awaitUploadFailure() {
        node("private upload failure") { it.text?.startsWith("Private upload stopped.") == true }
    }

    private fun confirmActivation() {
        click("Activate sync")
        node("Activate sync?")
        click("Activate verified stage")
    }

    private fun awaitSyncFailure() {
        node("sync interruption") { it.text?.startsWith("Sync stopped.") == true }
    }

    private val editedAfterActivation get() = editedDuringStaging + " queued across activation"
    private val editedBeforeRollback get() = "Sent while rollback was still open"
    private val editedWhileStopping get() = "Newest edit saved locally while confirmation is pending"
    private val heldRollbackEdit get() = "Saved while the fixture held an uncommitted write"

    private fun saveEditorText(original: String, updated: String) {
        setEditorText(original, updated)
        editorText(updated)
        click("Back")
        noteCard(updated)
    }

    private fun saveNewNote(text: String) {
        click("Add text note")
        setText(editorText(""), text)
        editorText(text)
        click("Back")
        noteCard(text)
    }

    private fun assertDriveGenerations(journal: MigrationFixtureJournal) {
        check(journal.generations().map { it.folderId }.containsAll(listOf("fixture-v1", "fixture-v2")))
        openBackups()
        node("Fixture v1 generation") { it.text?.endsWith(" · Fixture v1") == true }
        node("Fixture v2 generation") { it.text?.endsWith(" · Fixture v2") == true }
        click("Back")
    }

    private fun assertQueuedActivationEdit(journal: MigrationFixtureJournal) {
        val note = checkNotNull(journal.history.getNote(MigrationFixture.FORMATTED_ID))
        check(note.text == editedAfterActivation)
        check(NoteFormatting.decode(note.formatJson, note.text).any { it.style == NoteStyle.UNDERLINE })
        val history = journal.history.noteChanges(note.id)
        check(history.take(MigrationFixture.formatted.changes.size) == MigrationFixture.formatted.changes)
        check(history.last().inserted == " queued across activation")
    }

    private fun assertLaterLocalState(journal: MigrationFixtureJournal) {
        val note = checkNotNull(journal.history.getNote(MigrationFixture.FORMATTED_ID))
        check(note.text == editedDuringStaging)
        check(NoteFormatting.decode(note.formatJson, note.text).any { it.style == NoteStyle.UNDERLINE && it.start == 0 && it.end == 2 })
        check(journal.history.getNote(MigrationFixture.STAGING_DELETE_ID)?.trashedAtMillis != null)
        val created = journal.history.journalSnapshot().filterIsInstance<TextLog>().single { it.text == createdDuringStaging }
        check(!created.draft)
        check(journal.history.getNote(MigrationFixture.LEGACY_ID) == MigrationFixture.legacy.log)
        check(journal.history.getNote(MigrationFixture.CLEARED_ID) == MigrationFixture.cleared.log)
        check(journal.history.audioFile(MigrationFixture.VOICE_ID).length() > 0)
    }

    private fun assertOffline() {
        if (requireOffline) {
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            check(connectivity.activeNetwork == null) { "The disposable Android runner must be offline" }
        }
    }

    private fun inEmptyJournal(action: (MigrationFixtureJournal) -> Unit) {
        val activity = instrumentation.startActivitySync(FixtureMigrationActivity.intent(context, seeded = false)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as FixtureMigrationActivity
        try {
            node("Restore fixture journal")
            assertOffline()
            action(checkNotNull(activity.migrationFixture))
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    private fun openMenu(item: String) {
        click("Open journal menu")
        click(item)
    }

    private fun openBackups() {
        openMenu("Backup and restore")
        node("Fixture Drive storage · offline")
        click("List fixture backups")
    }

    private fun restore(generation: String) {
        click(generation) { it.text?.endsWith(" · $generation") == true }
        click("Verify and restore")
    }

    private fun createPreview() {
        click("Preview saved text")
        node("a verified checkpoint") { it.text?.startsWith("Verified checkpoint") == true }
    }

    private fun preview(journal: MigrationFixtureJournal): TextMigrationPreview {
        var result: TextMigrationPreview? = null
        instrumentation.runOnMainSync { result = journal.preview }
        return checkNotNull(result)
    }

    private fun discard(journal: MigrationFixtureJournal) {
        click("Discard preview")
        node("Preview saved text")
        instrumentation.runOnMainSync { check(journal.preview == null && journal.checkpoint == null) }
    }

    private fun setEditorText(original: String, replacement: String) {
        setText(openEditor(original), replacement)
    }

    private fun setText(editor: AccessibilityNodeInfo, replacement: String) {
        val input = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, replacement) }
        check(editor.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, input)) { "The normal note editor could not save the fixture edit" }
    }

    private fun openEditor(text: String): AccessibilityNodeInfo {
        check(noteCard(text).performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "Could not open the fixture note" }
        return editorText(text)
    }

    private fun editorText(text: String): AccessibilityNodeInfo = node("normal editor with $text") {
        it.isEditable && it.contentDescription?.toString() == "Note content" && it.text?.toString().orEmpty() == text
    }

    private fun noteCard(text: String): AccessibilityNodeInfo = node("journal card for $text", activeWindowOnly = true) { card ->
        card.isEnabled && card.actionList.any {
            it.id == AccessibilityNodeInfo.ACTION_CLICK && it.label?.toString() == "Open note"
        } && find(card) { it.text?.contains(text) == true } != null
    }

    private fun play(journal: MigrationFixtureJournal) {
        val recording = journal.history.audioFile(MigrationFixture.VOICE_ID)
        val bytes = context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() }
        check(bytes.contentEquals(recording.readBytes()))
        verifyRestoredRecording(recording)
        click("Play quick preview")
        node("Quick playback timeline")
    }

    private fun sourceState(journal: MigrationFixtureJournal): Triple<List<JournalEntry>, Map<String, List<NoteChange>>, String> {
        val entries = journal.history.journalSnapshot()
        val changes = entries.filterIsInstance<TextLog>().associate { it.id to journal.history.noteChanges(it.id) }
        return Triple(entries, changes, journal.history.audioFile(MigrationFixture.VOICE_ID).backupSha256())
    }

    private fun click(label: String, matches: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) }) {
        // A visible label can precede an enabled control while Compose applies the latest input.
        node("clickable $label") { candidate ->
            if (!candidate.isEnabled || !matches(candidate)) return@node false
            var target: AccessibilityNodeInfo? = candidate
            while (target != null && !target.isClickable) target = target.parent
            target?.let { it.isEnabled && it.performAction(AccessibilityNodeInfo.ACTION_CLICK) } == true
        }
    }

    private fun node(
        label: String,
        activeWindowOnly: Boolean = false,
        matches: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) },
    ): AccessibilityNodeInfo {
        val info = automation.serviceInfo
        info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        automation.serviceInfo = info
        val deadline = SystemClock.uptimeMillis() + 40_000L
        do {
            val active = listOfNotNull(automation.rootInActiveWindow)
            val roots = if (activeWindowOnly) active else active + automation.windows.mapNotNull { it.root }
            for (root in roots) {
                if (root.packageName?.toString() == context.packageName) find(root, matches)?.let { return it }
            }
            SystemClock.sleep(120L)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Missing fixture UI $label")
    }

    private fun find(node: AccessibilityNodeInfo, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && matches(node)) return node
        for (index in 0 until node.childCount) {
            node.getChild(index)?.let { find(it, matches)?.let { found -> return found } }
        }
        return null
    }

    private fun describes(node: AccessibilityNodeInfo, label: String): Boolean =
        node.text?.toString() == label || node.contentDescription?.toString() == label

    private companion object {
        const val editedDuringStaging = MigrationFixture.FORMATTED_TEXT + "!"
        const val createdDuringStaging = "New local note while the batch is pending"
    }
}
