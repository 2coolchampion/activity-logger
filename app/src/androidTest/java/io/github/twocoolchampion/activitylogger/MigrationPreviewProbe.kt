package io.github.twocoolchampion.activitylogger

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Instrumentation
import android.content.Intent
import android.net.ConnectivityManager
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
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
        val editor = openEditor(original)
        val input = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, replacement) }
        check(editor.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, input)) { "The normal note editor could not save the fixture edit" }
    }

    private fun openEditor(text: String): AccessibilityNodeInfo {
        check(noteCard(text).performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "Could not open the fixture note" }
        return editorText(text)
    }

    private fun editorText(text: String): AccessibilityNodeInfo = node("normal editor with $text") {
        it.isEditable && it.text?.toString() == text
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
        var target: AccessibilityNodeInfo? = node(label) { it.isEnabled && matches(it) }
        while (target != null && !target.isClickable) target = target.parent
        check(target?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) { "Could not click $label" }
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
}
