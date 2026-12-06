package io.github.twocoolchampion.activitylogger

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import java.io.File
import java.nio.file.Files

internal class FirstPhoneStagingProbe(private val probe: Instrumentation, private val args: Bundle) {
    private val context = probe.targetContext
    private val automation = probe.uiAutomation
    private val history = (context.applicationContext as ActivityLoggerApplication).voiceHistory
    private val outbox = checkNotNull(history.migrationStage)

    fun run(phase: String) {
        if (!BuildConfig.ENABLE_HANDSET_REHEARSAL) {
            trustFixtureCertificate(Base64.decode(arg("fixture_cert"), Base64.DEFAULT))
        }
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        }
        if (phase == "release-cancel") seedNormalJournal()
        val browser = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                val url = intent.data ?: return null
                if (intent.action != Intent.ACTION_VIEW || url.scheme != "https") return null
                probe.sendStatus(2, Bundle().apply { putString("fixture_browser_url", url.toString()) })
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        probe.addMonitor(browser)
        val launcher = probe.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            if (phase == "release-resume") {
                saveInEditor(laterText)
                history.moveToTrash(deletedId, System.currentTimeMillis())
                check(outbox.status()?.pending == true)
            }
            if (phase == "release-activation-restart") {
                val pendingActivation = checkNotNull(outbox.status()?.activation)
                check(pendingActivation.cursor == null)
                saveInEditor(afterConfirmationText)
                await("saved note queued while activation was pending") { outbox.status()?.pending == true }
            }
            if (phase == "release-return-restart") {
                check(outbox.status()?.stopping == MigrationStageStop.ROLLBACK_PENDING)
                checkNotNull(outbox.pendingBatch())
                saveInEditor(duringReturnText)
            }
            if (phase == "release-local-save") {
                val localStatus = checkNotNull(outbox.status())
                check(localStatus.stopping == MigrationStageStop.ROLLED_BACK)
                saveInEditor(afterReturnText)
                check(outbox.status() == localStatus)
            }
            click("Open journal menu")
            click("Prepare private sync (rehearsal)")
            when (phase) {
                "release-cancel" -> {
                    signIn(2)
                    click("Cancel setup")
                    node("Setup cancelled. Saved notes are still on this device.")
                    check(outbox.status() == null)
                    check(history.getNote(noteId)?.text == savedText)
                }
                "release-abandon" -> {
                    signIn(2)
                    check(history.saveNote(NoteEditor("release-abandoned-review-note", "Saved during abandoned review",
                        1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
                    click("Start private upload")
                    node("Refresh the preview before uploading changed text.")
                    check(outbox.status() == null)
                    click("Cancel setup")
                    node("Setup cancelled. Saved notes are still on this device.")
                    node(connectLabel)
                    check(outbox.status() == null)
                    check(history.getNote("release-abandoned-review-note")?.text == "Saved during abandoned review")
                }
                "release-discard-lost" -> {
                    signIn(3)
                    click("Start private upload")
                    node("Private upload verified")
                    click("Discard private upload")
                    click("Confirm discard")
                    node("Cloud reply interrupted. Saved notes are still on this device.")
                    buttonReady("Check cloud status")
                    check(outbox.status()?.stopping == MigrationStageStop.CANCEL_PENDING)
                }
                "release-discard-restart" -> {
                    node("Private upload discarded. Saved notes are still on this device.")
                    node(connectLabel)
                    check(outbox.status()?.stopping == MigrationStageStop.CANCELLED)
                    check(history.getNote(noteId)?.text == savedText)
                }
                "release-before-commit" -> {
                    signIn(3)
                    check(history.saveNote(NoteEditor("release-stale-preview-note", "Saved while the review was open",
                        1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
                    click("Start private upload")
                    node("Refresh the preview before uploading changed text.")
                    node("Review 4 saved notes for release-rehearsal-staged")
                    check(outbox.status()?.stopping == MigrationStageStop.CANCELLED)
                    click("Start private upload")
                    node("Private upload pending")
                    node("Private upload paused. Saved notes are still on this device.")
                    buttonReady("Resume private upload")
                    check(outbox.status()?.batches == 0L && outbox.status()?.pending == true)
                }
                "release-after-commit" -> {
                    node("Private upload pending")
                    click("Resume private upload")
                    node("Private upload paused. Saved notes are still on this device.")
                    buttonReady("Resume private upload")
                    check(outbox.status()?.batches == 0L && outbox.status()?.pending == true)
                }
                "release-resume" -> {
                    click("Resume private upload")
                    node("Private upload verified")
                    val status = checkNotNull(outbox.status())
                    check(status.verified == history.stagedMigrationCheckpoint() && !status.pending)
                    check(history.getNote(noteId)?.text == savedText)
                    check(history.getNote(deletedId)?.trashedAtMillis != null)
                    check(history.backupEntries().any { it.id == recordingId })
                    verifyRestoredRecording(history.audioFile(recordingId))
                    verifyDriveGenerations()
                    if (!BuildConfig.ENABLE_HANDSET_REHEARSAL) {
                        click("Back")
                        click("Open journal menu")
                        click("Backup and restore")
                        node("Backup and restore")
                    }
                }
                "release-activation-cancel" -> {
                    click("Review activation")
                    node("Activate verified journal?")
                    click("Keep private")
                    node("Private upload verified")
                    check(outbox.status()?.activation == null)
                    check(history.getNote(noteId)?.text == savedText)
                }
                "release-activation-lost" -> {
                    val reviewed = checkNotNull(outbox.status()?.verified)
                    click("Review activation")
                    click("Activate journal")
                    node("Activation response interrupted. Your saves remain on this device.")
                    buttonReady("Check activation")
                    check(outbox.status()?.activation == MigrationActivation(reviewed, cursor = null))
                }
                "release-activation-restart" -> {
                    node("Journal activated")
                    node("Later saves are waiting to sync.")
                    val status = checkNotNull(outbox.status())
                    val activation = checkNotNull(status.activation)
                    check(activation.cursor != null && status.batches == activation.checkpoint.through && status.pending)
                    check(history.journalSnapshot().filterIsInstance<TextLog>().any { it.text == afterConfirmationText })
                    check(history.getNote(noteId)?.text == savedText)
                    check(history.getNote(deletedId)?.trashedAtMillis != null)
                    verifyRestoredRecording(history.audioFile(recordingId))
                    verifyDriveGenerations()
                }
                "release-live-lost" -> {
                    val syncedThrough = checkNotNull(outbox.status()).batches
                    click("Sync pending notes")
                    node("Sync paused. Saved notes are still on this device.")
                    buttonReady("Sync pending notes")
                    check(outbox.status()?.batches == syncedThrough)
                    check(outbox.pendingBatch()?.number == syncedThrough + 1)
                }
                "release-live-retry" -> {
                    click("Sync pending notes")
                    node("No saves waiting to sync.")
                    check(outbox.status()?.pending == false && outbox.pendingBatch() == null)
                }
                "release-return-lost" -> {
                    node("No saves waiting to sync.")
                    saveFromWidget(beforeReturnText)
                    node("Later saves are waiting to sync.")
                    click("Sync pending notes")
                    node("Sync paused. Saved notes are still on this device.")
                    val pending = checkNotNull(outbox.pendingBatch())
                    click("Return to local use")
                    click("Confirm return to local use")
                    node("Return to local use pending")
                    node("Cloud reply interrupted. Saved notes are still on this device.")
                    buttonReady("Check cloud status")
                    check(outbox.status()?.stopping == MigrationStageStop.ROLLBACK_PENDING)
                    check(outbox.pendingBatch() == pending)
                }
                "release-return-restart" -> {
                    node("Local use restored")
                    check(outbox.status()?.stopping == MigrationStageStop.ROLLED_BACK)
                    check(outbox.pendingBatch() == null)
                    check(history.journalSnapshot().filterIsInstance<TextLog>().any { it.text == duringReturnText })
                    verifyRestoredRecording(history.audioFile(recordingId))
                    verifyDriveGenerations()
                }
                "release-local-save" -> {
                    node("Local use restored")
                    check(history.journalSnapshot().filterIsInstance<TextLog>().any { it.text == afterReturnText })
                }
                else -> error("Unknown release staging phase $phase")
            }
        } finally {
            probe.removeMonitor(browser)
            probe.runOnMainSync { launcher.finish() }
        }
    }

    private fun seedNormalJournal() {
        val initial = NoteEditor(noteId, "Formatted", 1_000L, "Europe/Zagreb", draft = false)
        check(history.saveNote(initial, done = true, atMillis = 2_000L))
        check(history.saveNote(initial.copy(text = savedText, formatJson = "[[\"b\",0,9]]"), done = true, atMillis = 5_000L))
        check(history.saveNote(NoteEditor(deletedId, "Retire this local note", 1_000L, "UTC", draft = false),
            done = true, atMillis = 2_000L))
        val audio = history.begin(recordingId)
        context.assets.open(MigrationFixture.TONE_ASSET).use { input -> audio.outputStream().use { input.copyTo(it) } }
        check(history.finish(recordingId, interrupted = false))
        verifyDriveGenerations()
    }

    private fun verifyDriveGenerations() {
        val audio = history.audioFile(recordingId).readBytes()
        val engine = BackupEngine(MigrationFixtureDrive(audio) {}, context.cacheDir, history::audioFile)
        for ((folder, expected) in listOf("fixture-v1" to MigrationFixture.legacy, "fixture-v2" to MigrationFixture.formatted)) {
            val generation = engine.generations().single { it.folderId == folder }
            val directory = Files.createTempDirectory(context.cacheDir.toPath(), "release-drive-proof-").toFile()
            try {
                val logs = engine.restore(generation, directory).logs
                val note = checkNotNull(logs.single { it.metadata.id == expected.log.id }.note)
                check(note.text() == expected.log.text && note.legacyUpdatedAt == expected.log.legacyUpdatedAt)
                check(note.formatJson() == expected.log.formatJson)
                val recording = File(directory, "recordings/${MigrationFixture.VOICE_ID}.m4a")
                check(audio.contentEquals(recording.readBytes()))
                verifyRestoredRecording(recording)
            } finally {
                directory.deleteRecursively()
            }
        }
    }

    private fun saveInEditor(text: String) {
        click("Add text note")
        saveOpenEditor(text)
    }

    private fun saveFromWidget(text: String) {
        val widget = probe.startActivitySync(Intent(context, WidgetNoteActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            saveOpenEditor(text)
        } finally {
            probe.runOnMainSync { widget.finish() }
        }
    }

    private fun saveOpenEditor(text: String) {
        val editor = node("regular note editor") { it.isEditable && it.contentDescription?.toString() == "Note content" }
        setText(editor, text)
        node("later local note text") { it.isEditable && it.text?.toString() == text }
        click("Back")
        // An autosaved draft can contain the final text before the Back action
        // finishes the note and writes the sync outbox in the same transaction.
        await("committed ordinary journal save") {
            history.journalSnapshot().filterIsInstance<TextLog>().any { !it.draft && it.text == text }
        }
    }

    private val connectLabel get() = if (BuildConfig.ENABLE_HANDSET_REHEARSAL) "Connect to rehearsal" else "Sign in as owner"

    private fun signIn(count: Int) {
        node("Prepare private sync")
        setText(field("rehearsal-origin"), arg("fixture_origin"))
        if (BuildConfig.ENABLE_HANDSET_REHEARSAL) {
            val pin = arg("fixture_fingerprint")
            if (args.getString("release_staging_phase") == "release-cancel") {
                val wrongPin = (if (pin.first() == '0') "1" else "0") + pin.drop(1)
                setText(field("rehearsal-certificate"), wrongPin)
                click(connectLabel)
                node("Could not verify the rehearsal host certificate. Check the fingerprint and the host.")
            }
            setText(field("rehearsal-certificate"), pin)
            click(connectLabel)
            setText(field("rehearsal-owner-code"), arg("fixture_owner_code"))
            click("Approve rehearsal")
        } else click(connectLabel)
        node("Review $count saved notes for release-rehearsal-staged")
        node(savedText)
    }

    private fun field(id: String) = node(id) { it.isEditable && it.viewIdResourceName == id }

    private fun arg(key: String) = checkNotNull(args.getString(key)) { "Missing instrumentation argument $key" }

    private fun setText(node: AccessibilityNodeInfo, text: String) {
        val value = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        check(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, value)) { "Could not set the rehearsal field" }
    }

    private fun buttonReady(label: String) = node(label) { candidate ->
        describes(candidate, label) && clickable(candidate)?.isEnabled == true
    }

    private fun click(label: String) {
        node("clickable $label") { candidate ->
            if (!describes(candidate, label)) return@node false
            clickable(candidate)?.let { it.isEnabled && it.performAction(AccessibilityNodeInfo.ACTION_CLICK) } == true
        }
    }

    private fun clickable(candidate: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var target: AccessibilityNodeInfo? = candidate
        while (target != null && !target.isClickable) target = target.parent
        return target
    }

    private fun node(label: String, matches: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) }): AccessibilityNodeInfo {
        var result: AccessibilityNodeInfo? = null
        await("rehearsal UI $label") {
            val roots = sequenceOf(automation.rootInActiveWindow) + automation.windows.asSequence().map { it.root }
            result = roots.filterNotNull().filter { it.packageName?.toString() == context.packageName }
                .firstNotNullOfOrNull { find(it, matches) }
            result != null
        }
        return checkNotNull(result)
    }

    private fun find(node: AccessibilityNodeInfo, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && matches(node)) return node
        for (index in 0 until node.childCount) {
            node.getChild(index)?.let { find(it, matches)?.let { match -> return match } }
        }
        return null
    }

    private fun await(label: String, ready: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 40_000L
        do {
            if (ready()) return
            SystemClock.sleep(120L)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Missing $label")
    }

    private fun describes(node: AccessibilityNodeInfo, label: String) =
        node.text?.toString() == label || node.contentDescription?.toString() == label

    private companion object {
        const val noteId = "release-formatted-note"
        const val deletedId = "release-delete-note"
        const val recordingId = "release-local-recording"
        const val savedText = "Formatted text 🌱"
        const val laterText = "Saved later through the regular editor."
        const val afterConfirmationText = "Saved after the activation response was lost."
        const val beforeReturnText = "Saved before the interrupted return to local use."
        const val duringReturnText = "Saved while return to local use was pending."
        const val afterReturnText = "Saved after returning to local use."
    }
}
