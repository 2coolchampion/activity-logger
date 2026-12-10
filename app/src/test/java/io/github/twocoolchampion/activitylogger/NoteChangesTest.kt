package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class NoteChangesTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory.get(context)

    @Test
    fun `version two migrates active draft and trash as known baselines and preserves the legacy save time`() {
        val path = context.getDatabasePath("activity-logger.db")
        path.parentFile?.mkdirs()
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            db.execSQL(
                """CREATE TABLE voice_logs (id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL,
                zone_id TEXT NOT NULL, state TEXT NOT NULL, duration INTEGER, trashed_at INTEGER)"""
            )
            db.execSQL(
                """CREATE TABLE text_logs (id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL,
                zone_id TEXT NOT NULL, trashed_at INTEGER, text TEXT NOT NULL, updated_at INTEGER NOT NULL, draft INTEGER NOT NULL)"""
            )
            db.execSQL(
                "INSERT INTO voice_logs VALUES ('audio', 62, 'UTC', 'interrupted', 2000, NULL)"
            )
            db.execSQL(
                "INSERT INTO text_logs VALUES ('draft', 100, 'Europe/Zagreb', NULL, 'First 👋', 500, 1)"
            )
            db.execSQL(
                "INSERT INTO text_logs VALUES ('trashed', 201, 'UTC', 909, 'In trash', 660, 0)"
            )
            db.version = 2
        }
        history.open()
        val draft = history.latestDraft()!!
        assertEquals("draft", draft.id)
        assertEquals("Europe/Zagreb", draft.zoneId)
        assertEquals(100L, draft.startedAtMillis)
        assertEquals(500L, draft.updatedAtMillis)
        assertTrue(draft.legacyUpdatedAt)
        assertEquals(listOf(NoteChange.baseline("First 👋", 500)), history.noteChanges(draft.id))
        assertEquals(909L, history.getNote("trashed")!!.trashedAtMillis)
        assertEquals(listOf(NoteChange.baseline("In trash", 660)), history.noteChanges("trashed"))
        assertEquals(2000L, history.voiceSnapshot().single().durationMillis)

        val format = """[["b",0,5]]"""
        val editor = NoteEditor.from(draft).copy(formatJson = format)
        history.saveFixtureNote(editor, done = true, atMillis = 800)
        assertEquals(500L, history.getNote(draft.id)!!.updatedAtMillis)
        assertTrue(history.getNote(draft.id)!!.legacyUpdatedAt)
        assertEquals(format, history.getNote(draft.id)!!.formatJson)
        assertEquals(1, history.noteChanges(draft.id).size)
        history.saveFixtureNote(editor.copy(text = "First 👋!"), done = true, atMillis = 900)
        val reopened = VoiceHistory(context)
        assertFalse(reopened.getNote(draft.id)!!.legacyUpdatedAt)
        assertEquals(900L, reopened.getNote(draft.id)!!.updatedAtMillis)
        assertEquals(listOf(1, 2), reopened.noteChanges(draft.id).map { it.groupId })
    }

    @Test
    fun `each mutation records its input time and grouping interval while formatting and visits preserve the last edit`() {
        val editor = NoteEditor.new().copy(startedAtMillis = 5)
        fun change(text: String, time: Long, gap: Long = 3000L) =
            history.saveFixtureNote(
                editor.copy(text = text),
                done = false,
                atMillis = time,
                burstGapMillis = gap,
            )
        change("a", 10)
        change("ab", 20)
        change("abc", 1000, 500)
        change("ab", 1100)
        change("a", 1200)
        change("👋", 1250)
        change("👑", 1300)
        val edits = history.noteChanges(editor.id)
        assertEquals(listOf(1, 1, 3, 4, 4, 6, 6), edits.map { it.groupId })
        assertEquals(listOf(10L, 20L, 1000L, 1100L, 1200L, 1250L, 1300L), edits.map { it.atMillis })
        assertEquals(500L, edits[2].gapMillis)
        assertEquals("👋", edits.last().removed)
        assertEquals("👑", edits.last().inserted)
        val current = NoteEditor.from(history.getNote(editor.id)!!)
        history.saveFixtureNote(
            current.copy(formatJson = """[["u",0,2]]"""),
            done = true,
            atMillis = 9000,
        )
        assertEquals(edits, history.noteChanges(editor.id))
        assertEquals(1300L, history.getNote(editor.id)!!.updatedAtMillis)
        assertFalse(history.getNote(editor.id)!!.draft)
        assertEquals(listOf("👑"), history.backupEntries().map { it.text })
    }

    @Test
    fun `queued captures retain input times including exact interval boundary and backwards clock`() =
        runBlocking {
            val queue = NoteAutosave(history)
            val editor = NoteEditor.new()
            val first = queue.submit(editor.copy(text = "a", editedAtMillis = 100))
            val second = queue.submit(editor.copy(text = "ab", editedAtMillis = 3100), first)
            val latest = editor.copy(text = "abc", editedAtMillis = 50)
            val third = queue.submit(latest, second)
            val finished = queue.finish(latest, third, editedDraft = false).await()
            assertFalse(checkNotNull(finished.note).draft)
            queue.closeWhenSaved {}

            val changes = history.noteChanges(editor.id)
            assertEquals(listOf(100L, 3100L, 50L), changes.map { it.atMillis })
            assertEquals(listOf(1, 2, 3), changes.map { it.groupId })
            assertEquals(50L, history.getNote(editor.id)!!.updatedAtMillis)
        }

    @Test
    fun `a keyboard updating its composing word records the changed letters in one insertion burst`() {
        val editor = NoteEditor.new().copy(text = "hel world")
        history.saveFixtureNote(editor, false, 10)
        // The composing range includes "hel", even though only one letter was added.
        history.saveFixtureNote(
            editor.copy(text = "hell world", editOffset = 0, editRemovedCount = 3),
            false,
            20,
        )
        history.saveFixtureNote(
            editor.copy(text = "hello world", editOffset = 0, editRemovedCount = 4),
            false,
            30,
        )
        // The IME replaces a range including unchanged text on either side.
        history.saveFixtureNote(
            editor.copy(text = "hallo world", editOffset = 0, editRemovedCount = 5),
            false,
            40,
        )
        val changes = history.noteChanges(editor.id)
        assertEquals(listOf("insert", "insert", "insert", "replace"), changes.map { it.kind })
        assertEquals(listOf(1, 1, 1, 4), changes.map { it.groupId })
        assertEquals(listOf(0, 3, 4, 1), changes.map { it.offset })
        assertEquals(listOf("hel world", "l", "o", "a"), changes.map { it.inserted })
        assertEquals("e", changes.last().removed)
    }

    @Test
    fun `identical letters use the native edit range and permanent deletion removes revision data`() {
        val editor = NoteEditor.new().copy(text = "aaa")
        history.saveFixtureNote(editor, false)
        history.saveFixtureNote(
            editor.copy(text = "aaaa", editOffset = 0, editRemovedCount = 0),
            false,
        )
        assertEquals(0, history.noteChanges(editor.id).last().offset)
        history.saveFixtureNote(
            editor.copy(text = "aaa", editOffset = 1, editRemovedCount = 1),
            true,
        )
        val last = history.noteChanges(editor.id).last()
        assertEquals(1, last.offset)
        assertEquals("a", last.removed)
        history.moveToTrash(editor.id, 1000)
        assertFalse(history.saveFixtureNote(editor.copy(text = "Late"), true))
        assertEquals(3, history.noteChanges(editor.id).size)
        history.deletePermanently(setOf(editor.id))
        assertTrue(history.noteChanges(editor.id).isEmpty())
    }
}
