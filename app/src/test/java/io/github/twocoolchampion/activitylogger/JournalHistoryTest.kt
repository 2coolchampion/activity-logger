package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class JournalHistoryTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory.get(context)

    @Test
    fun `a typed note reopens with its content and Done keeps a single log`() {
        val draft = NoteEditor.new().copy(text = "Spent 20 minutes walking.")
        assertTrue(history.saveNote(draft, done = false))

        val restarted = VoiceHistory(context)
        val latest = restarted.latestDraft()!!
        assertEquals(draft.id, latest.id)
        assertEquals("Spent 20 minutes walking.", latest.text)

        assertTrue(restarted.saveNote(NoteEditor.from(latest).copy(text = "Walked to the library."), done = true))
        assertNull(restarted.latestDraft())
        val saved = restarted.journalSnapshot().single() as TextLog
        assertEquals(draft.id, saved.id)
        assertEquals(draft.startedAtMillis, saved.startedAtMillis)
        assertEquals("Walked to the library.", saved.text)
    }

    @Test
    fun `unused notes and untouched templates stay out of history but clearing typed text is recorded`() {
        val draft = NoteEditor.new()
        val template = NoteEditor.new("Where:\nWhat I noticed:")
        assertFalse(history.saveNote(draft, done = true))
        assertFalse(history.saveNote(template, done = true))
        history.saveNote(draft.copy(text = "Started typing"), done = false)
        assertTrue(history.saveNote(draft, done = true))
        assertEquals("", (history.journalSnapshot().single() as TextLog).text)
        assertEquals(listOf("insert", "delete"), history.noteChanges(draft.id).map { it.kind })
    }

    @Test
    fun `restoring a note from trash keeps its original text and time`() {
        val editor = NoteEditor.new().copy(text = "Recorded a short reminder")
        history.saveNote(editor, done = true)
        val original = history.journalSnapshot().single()
        val trashedAt = 80_000_000L
        history.moveToTrash(original.id, trashedAt)
        assertTrue(history.backupEntries().isEmpty())

        history.restore(original.id, trashedAt + VoiceHistory.TRASH_WINDOW_MILLIS - 1)
        assertEquals(original, history.journalSnapshot().single())
    }

    @Test
    fun `batch trash and undo affect only the selected notes`() {
        val editors = List(3) { index -> NoteEditor.new().copy(text = "Note $index") }
        editors.forEach { history.saveNote(it, done = true) }
        val selected = editors.take(2).mapTo(mutableSetOf()) { it.id }
        val now = 1_800_000_000_000L

        assertEquals(selected, history.moveToTrash(selected + "missing", now))
        assertEquals(listOf(editors.last().id), history.backupEntries().map { it.id })
        assertEquals(selected, history.restore(selected, now + 10))
        assertEquals(editors.map { it.id }.toSet(), history.backupEntries().map { it.id }.toSet())
    }

    @Test
    fun `permanent deletion removes expired trashed notes but cannot delete active notes`() {
        val trashed = NoteEditor.new().copy(text = "Trashed note")
        val active = NoteEditor.new().copy(text = "Active note")
        history.saveNote(trashed, done = true)
        history.saveNote(active, done = true)
        history.moveToTrash(trashed.id, 100L)

        history.deletePermanently(setOf(trashed.id, active.id))

        assertEquals(active.id, history.journalSnapshot().single().id)
        assertEquals("Active note", history.backupEntries().single().text)
    }

    @Test
    fun `schema version one upgrades without changing voice metadata or audio bytes`() {
        val database = context.getDatabasePath("activity-logger.db")
        database.parentFile?.mkdirs()
        SQLiteDatabase.openOrCreateDatabase(database, null).use { db ->
            db.execSQL(
                """
                CREATE TABLE voice_logs (
                    id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL,
                    zone_id TEXT NOT NULL, state TEXT NOT NULL,
                    duration INTEGER, trashed_at INTEGER
                )
                """.trimIndent(),
            )
            db.execSQL(
                "INSERT INTO voice_logs VALUES ('legacy', 100, 'UTC', 'saved', 1234, NULL)",
            )
            db.execSQL(
                "INSERT INTO voice_logs VALUES ('interrupted', 50, 'UTC', 'interrupted', 567, 101)",
            )
            db.version = 1
        }
        val sample = byteArrayOf(17, 18, 19)
        val legacyFile = history.audioFile("legacy")
        legacyFile.parentFile?.mkdirs()
        legacyFile.writeBytes(sample)

        history.open()
        history.saveNote(NoteEditor.new().copy(text = "A new note"), done = true)

        val migrated = history.voiceSnapshot().first()
        assertEquals("legacy", migrated.id)
        assertEquals(100L, migrated.startedAtMillis)
        assertEquals(1234L, migrated.durationMillis)
        assertEquals(101L, history.voiceSnapshot().last().trashedAtMillis)
        assertTrue(history.voiceSnapshot().last().interrupted)
        assertEquals(3, history.journalSnapshot().size)
        assertArrayEquals(sample, legacyFile.readBytes())
    }

    @Test
    fun `restore activates matching text and audio together and protects existing data`() {
        val audioDir = File(context.cacheDir, "restore").apply { mkdirs() }
        val bytes = byteArrayOf(7, 5, 2, 8)
        File(audioDir, "voice.m4a").writeBytes(bytes)
        val note = BackupLog("note", 200L, "UTC", text = "Before the meeting", updatedAtMillis = 204L)
        val voice = BackupLog("voice", 100L, "UTC", durationMillis = 1000L)

        history.restoreBackup(listOf(voice, note), audioDir)

        assertEquals(listOf(note.copy(changes = listOf(NoteChange.baseline(note.text!!, note.updatedAtMillis))), voice), history.backupEntries())
        assertArrayEquals(bytes, history.audioFile("voice").readBytes())
        assertThrows(IllegalStateException::class.java) { history.restoreBackup(listOf(voice), audioDir) }
        assertEquals(listOf(note.copy(changes = listOf(NoteChange.baseline(note.text!!, note.updatedAtMillis))), voice), history.backupEntries())
        assertArrayEquals(bytes, history.audioFile("voice").readBytes())
    }

    @Test
    fun `missing restore audio does not leave partial notes or active files`() {
        val audioDir = File(context.cacheDir, "broken-restore").apply { mkdirs() }
        val note = BackupLog("note", 10, "UTC", text = "Valid text")
        val voice = BackupLog("not-downloaded", 15, "UTC", durationMillis = 1000)

        assertThrows(IllegalStateException::class.java) { history.restoreBackup(listOf(note, voice), audioDir) }
        assertTrue(history.journalSnapshot().isEmpty())
        assertFalse(history.audioFile(voice.id).exists())

        history.restoreBackup(listOf(note), audioDir)
        assertEquals(listOf(note.copy(changes = listOf(NoteChange.baseline(note.text!!, note.updatedAtMillis)))), history.backupEntries())
    }
}
