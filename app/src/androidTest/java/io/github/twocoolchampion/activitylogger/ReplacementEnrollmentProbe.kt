package io.github.twocoolchampion.activitylogger

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import java.nio.file.Files

/** Exercises the normal journal UI while the host drives the owner sign-in form and Android callback. */
internal class ReplacementEnrollmentProbe(private val probe: Instrumentation, private val args: Bundle) {
    private val context = probe.targetContext
    private val automation = probe.uiAutomation
    private val localHistory = (context.applicationContext as ActivityLoggerApplication).voiceHistory
    private val acceptedId = arg("accepted_note_id")

    fun run(phase: String) {
        trustFixtureCertificate(Base64.decode(arg("fixture_cert"), Base64.DEFAULT))
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        }
        if (phase == "replacement-enrollment-cancel") {
            check(localHistory.saveNote(NoteEditor(acceptedId, LOCAL_TEXT, 1_000L, "UTC", draft = false),
                done = true, atMillis = 2_000L))
        }
        val launcher = probe.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val browser = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                val url = intent.data ?: return null
                if (intent.action != Intent.ACTION_VIEW || url.scheme != "https") return null
                probe.sendStatus(2, Bundle().apply { putString("fixture_browser_url", url.toString()) })
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        val enrollment = probe.addMonitor(ReplacementEnrollmentActivity::class.java.name, null, false)
        probe.addMonitor(browser)
        var activity: ReplacementEnrollmentActivity? = null
        try {
            if (!phase.startsWith("device-removal-")) assertOlderCopy()
            click("Open journal menu")
            click("Join synced journal (fixture)")
            activity = probe.waitForMonitorWithTimeout(enrollment, 30_000) as? ReplacementEnrollmentActivity
                ?: error("The menu did not open replacement enrollment")
            val model = activity.replacementFixture
            val history = model.history
            when (phase) {
                "device-removal-before-join" -> {
                    node("Join a synced journal")
                    setText(node("fixture origin field") { it.isEditable }, arg("fixture_origin"))
                    click("Manage synced phones")
                }
                "device-removal-join", "device-removal-join-after-loss" -> {
                    val originalPresent = phase == "device-removal-join"
                    openEnrollmentReview()
                    if (originalPresent) node("Old phone: Enrolled") else node("Old phone: Removed")
                    click("Join this journal")
                    node("Manage synced phones")
                    check(model.enrolled != null)
                }
                "device-removal-after-join" -> {
                    noteCard(arg("old_queued_note"))
                    click("Manage synced phones")
                }
                "device-removal-replacement-write" -> {
                    node("Manage synced phones")
                    click("Add text note")
                    val text = arg("replacement_note")
                    setText(node("normal note editor", ::isNoteEditor), text)
                    node("replacement text in the editor") { isNoteEditor(it) && it.text?.toString() == text }
                    click("Back")
                    noteCard(text)
                    val cache = checkNotNull(history.replacementCache)
                    await("replacement save acknowledgement") { !cache.pending() }
                }
                "replacement-enrollment-cancel" -> {
                    signIn()
                    click("Cancel")
                    click("Show all")
                    noteCard(LOCAL_TEXT)
                    assertOlderCopy()
                }
                "replacement-enrollment" -> {
                    signIn()
                    click("Join this journal")
                    node("Retry")
                    node("Couldn’t verify the accepted journal. Try again to finish joining.")
                    assertOlderCopy()
                    check(history.getNote(acceptedId) == null)
                    click("Retry")
                    assertAccepted(history, arg("accepted_after"), editCount = 2)

                    click("Add text note")
                    val replacementNote = arg("replacement_note")
                    setText(node("normal note editor", ::isNoteEditor), replacementNote)
                    node("replacement text in the editor") { isNoteEditor(it) && it.text?.toString() == replacementNote }
                    click("Back")
                    noteCard(replacementNote)
                    val cache = checkNotNull(history.replacementCache)
                    await("replacement save acknowledgement") { !cache.pending() }
                    assertOlderCopy()
                }
                "replacement-enrollment-reopen" -> {
                    assertAccepted(history, arg("accepted_reopened"), editCount = 3)
                    noteCard(arg("replacement_note"))
                    assertOlderCopy()
                }
                "replacement-drive-recovery" -> verifyRecoveryAndBackup(model)
                else -> error("Unknown replacement enrollment phase $phase")
            }
        } finally {
            probe.removeMonitor(browser)
            probe.removeMonitor(enrollment)
            probe.runOnMainSync {
                activity?.finish()
                launcher.finish()
            }
        }
    }

    private fun signIn() {
        openEnrollmentReview()
        node("Old phone: Enrolled")
        node("Your old phone may have notes saved only on that device.")
    }

    private fun openEnrollmentReview() {
        node("Join a synced journal")
        setText(node("fixture origin field") { it.isEditable }, arg("fixture_origin"))
        click("Continue in browser")
        node("Review synced journal")
        node("latest cloud change") { it.text?.startsWith("Latest accepted cloud change: ") == true }
    }

    private fun assertOlderCopy() {
        val local = checkNotNull(localHistory.getNote(acceptedId))
        check(local.text == LOCAL_TEXT && local.startedAtMillis == 1_000L)
    }

    private fun assertAccepted(history: VoiceHistory, text: String, editCount: Int) {
        noteCard(text)
        val accepted = checkNotNull(history.getNote(acceptedId))
        check(accepted.text == text && accepted.zoneId == "Europe/Zagreb")
        check(NoteFormatting.decode(accepted.formatJson, text) == listOf(StyleRun(NoteStyle.BOLD, 0, 6)))
        val changes = history.noteChanges(acceptedId)
        check(changes.size == editCount && changes.first().inserted == arg("accepted_before"))
        check(history.getNote("fixture-retired") == null && history.getNote("fixture-retire-later") == null)
    }

    private fun verifyRecoveryAndBackup(model: ReplacementEnrollmentModel) {
        val history = model.history
        val backup = model.backup
        val accepted = arg("accepted_reopened")
        assertAccepted(history, accepted, editCount = 3)
        val originalGenerations = backup.generations()
        val older = originalGenerations.single { it.folderId == "fixture-recovery" }
        check(REVIVED_TEXT !in history.journalSnapshot().filterIsInstance<TextLog>().map(TextLog::text))

        openBackup()
        click("List fixture backups")
        scrollTo("Fixture recovery v2") { it.text?.endsWith(" · Fixture recovery v2") == true }
        click("Fixture recovery v2") { it.text?.endsWith(" · Fixture recovery v2") == true }
        node("Verified backup recovery")
        scrollTo("Current synced note")
        node("Current synced note")
        scrollTo("View accepted note")
        click("View accepted note")
        node("Accepted note at the joined checkpoint")
        node(accepted)
        click("Close accepted note")
        scrollTo("Deleted from synced journal")
        node("Deleted from synced journal")
        scrollTo("Backup-only note · unverified ID")
        node("Backup-only note · unverified ID")
        val olderEntries = backup.inspect(older).associateBy { it.original.id }
        val current = olderEntries.getValue(acceptedId)
        check(current.state == RecoveryDisposition.ACCEPTED && current.accepted?.text == accepted)
        check((current.original as TextLog).text == MigrationFixture.FORMATTED_TEXT)
        val retired = olderEntries.getValue("fixture-retired")
        check(retired.state == RecoveryDisposition.RETIRED)
        val retiredNote = retired.original as TextLog
        check(retiredNote.text == REVIVED_TEXT && retiredNote.startedAtMillis == MigrationFixture.CREATED &&
            retiredNote.updatedAtMillis == MigrationFixture.CREATED && retiredNote.zoneId == MigrationFixture.ZONE)
        check(olderEntries.getValue(MigrationFixture.PRE_SYNC_ID).state == RecoveryDisposition.UNVERIFIED)
        check(history.getNote("fixture-retired") == null && history.getNote(MigrationFixture.PRE_SYNC_ID) == null)
        val recording = olderEntries.getValue(MigrationFixture.VOICE_ID)
        val voice = recording.original as VoiceLog
        check(recording.state == RecoveryDisposition.RECORDING && voice.startedAtMillis == MigrationFixture.CREATED &&
            voice.zoneId == MigrationFixture.ZONE && voice.durationMillis == 500L)
        verifyRestoredRecording(checkNotNull(recording.audio))
        check(!history.audioFile(voice.id).exists())

        val beforeNewNote = System.currentTimeMillis()
        scrollTo("Copy deleted note to a new note")
        click("Copy deleted note to a new note")
        node("recovered text in normal editor") { isNoteEditor(it) && it.text?.toString() == REVIVED_TEXT }
        click("Back")
        noteCard(REVIVED_TEXT)
        val copied = history.journalSnapshot().filterIsInstance<TextLog>().single { it.text == REVIVED_TEXT }
        check(copied.id != retiredNote.id && copied.startedAtMillis >= beforeNewNote && !copied.draft)
        await("recovered copy at the accepted checkpoint") {
            history.replacementRecoveryCheckpoint()?.accepted?.get(copied.id)?.text == REVIVED_TEXT
        }

        openBackup()
        click("Back up now")
        node("Fixture backup verified.")
        val first = backup.generations().first()
        check(backup.generations().toSet() == originalGenerations.toSet() + first)
        assertBackedUpCopy(backup, first, copied)
        check(backup.inspect(older).associateBy { it.original.id } == olderEntries)
        click("Back")

        noteCard(REVIVED_TEXT).performAction(AccessibilityNodeInfo.ACTION_CLICK).also { check(it) }
        setText(node("normal note editor", ::isNoteEditor), EDITED_TEXT)
        node("edited recovery in normal editor") { isNoteEditor(it) && it.text?.toString() == EDITED_TEXT }
        click("Back")
        noteCard(EDITED_TEXT)
        val edited = checkNotNull(history.getNote(copied.id))
        check(edited.text == EDITED_TEXT && edited.startedAtMillis == copied.startedAtMillis &&
            edited.updatedAtMillis > copied.updatedAtMillis)
        await("later edit at the accepted checkpoint") {
            history.replacementRecoveryCheckpoint()?.accepted?.get(copied.id)?.text == EDITED_TEXT
        }

        openBackup()
        click("Back up now")
        node("Fixture backup verified.")
        val afterEdit = backup.generations()
        val latest = afterEdit.first()
        check(latest != first && latest.date > first.date && afterEdit.toSet() == originalGenerations.toSet() + first + latest)
        assertBackedUpCopy(backup, latest, edited)
        assertBackedUpCopy(backup, first, copied)

        click("Back")
        openBackup()
        click("Back up now")
        node("Fixture backup verified.")
        check(backup.generations() == afterEdit)
        check(backup.inspect(older).associateBy { it.original.id } == olderEntries)
        // Verify both earlier generations independently of the saved recovery copy.
        assertBackedUpCopy(backup, first, copied)
        withFreshDriveGeneration(backup, older) { restored ->
            check(restored.keys == olderEntries.keys)
            check(restored.getValue("fixture-retired").note?.text() == REVIVED_TEXT)
            check(restored.getValue(voice.id).metadata.durationMillis == 500L)
        }
        check(history.getNote(acceptedId)?.text == accepted && history.getNote(retiredNote.id) == null &&
            history.getNote(MigrationFixture.PRE_SYNC_ID) == null && !history.audioFile(voice.id).exists())
        assertOlderCopy()
    }

    private fun assertBackedUpCopy(backup: ReplacementFixtureBackup, generation: BackupGeneration, expected: TextLog) {
        withFreshDriveGeneration(backup, generation) { restored ->
            val log = restored.getValue(expected.id)
            val note = checkNotNull(log.note)
            check(note.text() == expected.text && note.formatJson() == expected.formatJson &&
                log.metadata.startedAtMillis == expected.startedAtMillis &&
                log.metadata.updatedAtMillis == expected.updatedAtMillis && log.metadata.zoneId == expected.zoneId)
            check("fixture-retired" !in restored && MigrationFixture.PRE_SYNC_ID !in restored)
            check(restored.getValue(acceptedId).note?.text() == arg("accepted_reopened"))
        }
    }

    private fun withFreshDriveGeneration(
        backup: ReplacementFixtureBackup,
        generation: BackupGeneration,
        verify: (Map<String, StagedLog>) -> Unit,
    ) {
        val stage = Files.createTempDirectory(context.cacheDir.toPath(), "replacement-drive-proof-").toFile()
        try {
            verify(backup.engine.restore(generation, stage).logs.associateBy { it.metadata.id })
        } finally {
            stage.deleteRecursively()
        }
    }

    private fun openBackup() {
        click("Open journal menu")
        click("Backup and restore")
        node("Fixture Drive storage · offline")
    }

    private fun scrollTo(label: String, matches: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) }) {
        probe.waitForIdleSync()
        val screen = context.resources.displayMetrics
        val x = screen.widthPixels / 2
        val top = screen.heightPixels * 2 / 5
        val bottom = screen.heightPixels * 4 / 5
        fun search(start: Int, end: Int): Boolean {
            repeat(10) {
                if (automation.rootInActiveWindow?.let { find(it, matches) } != null) return true
                ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(
                    "input swipe $x $start $x $end 350",
                )).use { it.readBytes() }
                SystemClock.sleep(200)
            }
            return false
        }
        check(search(bottom, top) || search(top, bottom)) { "Could not scroll to $label in the backup fixture" }
    }

    private fun arg(name: String): String = checkNotNull(args.getString(name)) { "Missing instrumentation argument $name" }

    private fun isNoteEditor(node: AccessibilityNodeInfo): Boolean =
        node.isEditable && node.contentDescription?.toString() == "Note content"

    private fun setText(node: AccessibilityNodeInfo, text: String) {
        val value = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        check(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, value)) { "Could not set fixture text" }
    }

    private fun noteCard(text: String) = node("journal card for $text") { card ->
        card.actionList.any { it.id == AccessibilityNodeInfo.ACTION_CLICK && it.label?.toString() == "Open note" } &&
            find(card) { it.text?.contains(text) == true } != null
    }

    private fun click(label: String, describesButton: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) }) {
        node("clickable $label") { candidate ->
            if (!candidate.isEnabled || !describesButton(candidate)) return@node false
            var target: AccessibilityNodeInfo? = candidate
            while (target != null && !target.isClickable) target = target.parent
            target?.let { it.isEnabled && it.performAction(AccessibilityNodeInfo.ACTION_CLICK) } == true
        }
    }

    private fun node(label: String, matches: (AccessibilityNodeInfo) -> Boolean = { describes(it, label) }): AccessibilityNodeInfo {
        var result: AccessibilityNodeInfo? = null
        await("fixture UI $label") {
            val roots = sequenceOf(automation.rootInActiveWindow) + automation.windows.asSequence().map { it.root }
            result = roots.filterNotNull().filter { it.packageName?.toString() == context.packageName }
                .firstNotNullOfOrNull { find(it, matches) }
            result != null
        }
        return checkNotNull(result)
    }

    private fun await(label: String, ready: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 40_000L
        do {
            if (ready()) return
            SystemClock.sleep(120L)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Missing $label")
    }

    private fun find(node: AccessibilityNodeInfo, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && matches(node)) return node
        for (index in 0 until node.childCount) {
            node.getChild(index)?.let { find(it, matches)?.let { match -> return match } }
        }
        return null
    }

    private fun describes(node: AccessibilityNodeInfo, label: String): Boolean =
        node.text?.toString() == label || node.contentDescription?.toString() == label

    private companion object {
        const val LOCAL_TEXT = "An older SQLite copy from this phone."
        const val REVIVED_TEXT = MigrationFixture.STAGING_DELETE_TEXT
        const val EDITED_TEXT = "$REVIVED_TEXT. Added after recovery."
    }
}
