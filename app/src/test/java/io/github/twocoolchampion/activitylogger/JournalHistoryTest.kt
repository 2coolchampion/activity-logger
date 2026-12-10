package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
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
        assertTrue(history.saveFixtureNote(draft, done = false))

        val restarted = VoiceHistory(context)
        val latest = restarted.latestDraft()!!
        assertEquals(draft.id, latest.id)
        assertEquals("Spent 20 minutes walking.", latest.text)

        assertTrue(
            restarted.saveFixtureNote(
                NoteEditor.from(latest).copy(text = "Walked to the library."),
                done = true,
            )
        )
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
        assertFalse(history.saveFixtureNote(draft, done = true))
        assertFalse(history.saveFixtureNote(template, done = true))
        history.saveFixtureNote(draft.copy(text = "Started typing"), done = false)
        assertTrue(history.saveFixtureNote(draft, done = true))
        assertEquals("", (history.journalSnapshot().single() as TextLog).text)
        assertEquals(listOf("insert", "delete"), history.noteChanges(draft.id).map { it.kind })
    }

    @Test
    fun `restoring a note from trash keeps its original text and time`() {
        val editor = NoteEditor.new().copy(text = "Recorded a short reminder")
        history.saveFixtureNote(editor, done = true)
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
        editors.forEach { history.saveFixtureNote(it, done = true) }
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
        history.saveFixtureNote(trashed, done = true)
        history.saveFixtureNote(active, done = true)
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
                """
                    .trimIndent()
            )
            db.execSQL("INSERT INTO voice_logs VALUES ('legacy', 100, 'UTC', 'saved', 1234, NULL)")
            db.execSQL(
                "INSERT INTO voice_logs VALUES ('interrupted', 50, 'UTC', 'interrupted', 567, 101)"
            )
            db.version = 1
        }
        val sample = byteArrayOf(17, 18, 19)
        val legacyFile = history.audioFile("legacy")
        legacyFile.parentFile?.mkdirs()
        legacyFile.writeBytes(sample)

        history.open()
        history.saveFixtureNote(NoteEditor.new().copy(text = "A new note"), done = true)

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
    fun `restore promotes the downloaded audio file and protects existing data`() {
        val bytes = byteArrayOf(7, 5, 2, 8)
        val note =
            BackupLog("note", 200L, "UTC", text = "Before the meeting", updatedAtMillis = 204L)
        val voice = BackupLog("voice", 100L, "UTC", durationMillis = 1000L)
        var originalFileKey: Any? = null

        history.restoreFrom { stage ->
            val staged = File(stage, "recordings/voice.m4a").apply { writeBytes(bytes) }
            originalFileKey = fileKey(staged)
            StagedJournal(listOf(StagedLog(voice), stagedNote(stage, note)))
        }

        val expected =
            listOf(
                note.copy(changes = listOf(NoteChange.baseline(note.text!!, note.updatedAtMillis))),
                voice,
            )
        val recording = history.audioFile(voice.id)
        assertEquals(expected, history.backupEntries())
        assertEquals(checkNotNull(originalFileKey), fileKey(recording))
        assertArrayEquals(bytes, recording.readBytes())
        assertFalse(restoreStage().exists())
        assertThrows(IllegalStateException::class.java) {
            history.restoreFrom {
                throw AssertionError("The eligibility check must run before download")
            }
        }
        assertEquals(expected, history.backupEntries())
        assertArrayEquals(bytes, recording.readBytes())
    }

    @Test
    fun `missing restore audio does not leave partial notes or active files`() {
        val note = BackupLog("note", 10, "UTC", text = "Valid text")
        val voice = BackupLog("not-downloaded", 15, "UTC", durationMillis = 1000)

        assertThrows(IllegalStateException::class.java) {
            history.restoreFrom { stage ->
                StagedJournal(listOf(stagedNote(stage, note), StagedLog(voice)))
            }
        }
        assertTrue(history.journalSnapshot().isEmpty())
        assertFalse(history.audioFile(voice.id).exists())
        assertFalse(restoreStage().exists())

        history.restoreFrom { stage -> StagedJournal(listOf(stagedNote(stage, note))) }
        assertEquals(
            listOf(
                note.copy(changes = listOf(NoteChange.baseline(note.text!!, note.updatedAtMillis)))
            ),
            history.backupEntries(),
        )
    }

    @Test
    fun `a staged history read failure rolls back notes and recordings already inserted`() {
        val good = BackupLog("good", 10L, "UTC", text = "A verified note")
        val voice = BackupLog("voice", 100L, "UTC", durationMillis = 1000L)
        assertThrows(IOException::class.java) {
            history.restoreFrom { stage ->
                File(stage, "recordings/voice.m4a").writeBytes(byteArrayOf(1, 2))
                val missing =
                    StagedLog(
                        BackupLog("missing", 200L, "UTC"),
                        StagedNote(null, null, File(stage, "missing-history.jsonl")),
                    )
                StagedJournal(listOf(stagedNote(stage, good), StagedLog(voice), missing))
            }
        }

        assertTrue(history.journalSnapshot().isEmpty())
        assertFalse(history.audioFile(voice.id).exists())
        assertFalse(restoreStage().exists())
    }

    @Test
    fun `restart clears a restore interrupted before promotion`() {
        val staged = File(restoreStage(), "recordings/voice.m4a")
        staged.parentFile!!.mkdirs()
        staged.writeBytes(byteArrayOf(1, 2))

        VoiceHistory(context).open()

        assertFalse(restoreStage().exists())
        assertFalse(history.audioFile("voice").exists())
        assertTrue(history.journalSnapshot().isEmpty())
    }

    @Test
    fun `restart rolls back a promoted recording with no committed rows`() {
        restoreStage().mkdirs()
        val promoted = history.audioFile("voice")
        promoted.parentFile!!.mkdirs()
        promoted.writeBytes(byteArrayOf(1, 2))
        simulateRestorePromotion(promoted.parentFile!!)

        VoiceHistory(context).open()

        assertFalse(restoreStage().exists())
        assertFalse(promoted.exists())
        assertTrue(history.journalSnapshot().isEmpty())
    }

    @Test
    fun `restart keeps committed recordings when a restore stage still exists`() {
        val voice = BackupLog("voice", 100L, "UTC", durationMillis = 1000L)
        val bytes = byteArrayOf(7, 5, 2, 8)
        history.restoreFrom { stage ->
            File(stage, "recordings/voice.m4a").writeBytes(bytes)
            StagedJournal(listOf(StagedLog(voice)))
        }
        // Simulate process death after the SQLite commit and before staging cleanup.
        restoreStage().mkdirs()
        File(restoreStage(), "manifest").writeText("download metadata")
        val promotedDirectory = history.audioFile(voice.id).parentFile!!
        simulateRestorePromotion(promotedDirectory)

        val restarted = VoiceHistory(context)
        restarted.open()

        assertFalse(restoreStage().exists())
        assertArrayEquals(bytes, restarted.audioFile(voice.id).readBytes())
        assertFalse(File(promotedDirectory, ".restore-promotion").exists())
        assertEquals(listOf(voice), restarted.backupEntries())
    }

    @Test
    fun `restore rechecks eligibility when a local note arrives during download`() {
        val local = NoteEditor.new().copy(text = "New local note")
        val voice = BackupLog("voice", 100L, "UTC", durationMillis = 1000L)
        val worker = Executors.newSingleThreadExecutor()
        try {
            assertThrows(IllegalStateException::class.java) {
                history.restoreFrom { stage ->
                    File(stage, "recordings/voice.m4a").writeBytes(byteArrayOf(1, 2))
                    assertTrue(
                        worker
                            .submit<Boolean> { history.saveFixtureNote(local, done = true) }
                            .get(5, TimeUnit.SECONDS)
                    )
                    StagedJournal(listOf(StagedLog(voice)))
                }
            }
        } finally {
            worker.shutdownNow()
        }

        assertEquals(local.text, history.getNote(local.id)?.text)
        assertFalse(history.audioFile(voice.id).exists())
        assertFalse(restoreStage().exists())
    }

    @Test
    fun `a second restore cannot use a staging area while the first is downloading`() {
        val note = BackupLog("first", 200L, "UTC", text = "The first restore")
        history.restoreFrom { stage ->
            val imported = stagedNote(stage, note)
            assertThrows(IllegalStateException::class.java) {
                history.restoreFrom { throw AssertionError("A second restore must not start") }
            }
            StagedJournal(listOf(imported))
        }
        assertEquals(note.text, history.getNote(note.id)?.text)
        assertFalse(restoreStage().exists())
    }

    @Test
    fun `restart preserves unrelated audio when incomplete staging exists`() {
        val saved = history.audioFile("unmatched")
        saved.parentFile!!.mkdirs()
        val bytes = byteArrayOf(6, 8, 9)
        saved.writeBytes(bytes)
        restoreStage().mkdirs()
        File(restoreStage(), ".restore-promotion").writeText("a928eabe-9151-4a18-847f-d5ddd114825f")

        val restarted = VoiceHistory(context)
        restarted.open()

        assertFalse(restoreStage().exists())
        assertArrayEquals(bytes, saved.readBytes())
        assertTrue(restarted.restoreEligibility().unrecognizedFiles)
    }

    private fun simulateRestorePromotion(promotedDirectory: File) {
        val identifier = "99d5af7b-4b77-41f6-adc1-531a0457803f"
        File(restoreStage(), ".restore-promotion").writeText(identifier)
        File(promotedDirectory, ".restore-promotion").writeText(identifier)
    }

    private fun restoreStage(): File = File(context.filesDir, "pending-journal-restore")

    private fun stagedNote(stage: File, note: BackupLog): StagedLog {
        val text = checkNotNull(note.text)
        val content = File(stage, "${note.id}.txt").apply { writeText(text) }
        val changes =
            File(stage, "${note.id}.jsonl").apply {
                writeText(
                    NoteChange.baseline(text, note.updatedAtMillis).backupJson().toString() + "\n"
                )
            }
        return StagedLog(
            note.copy(text = null),
            StagedNote(
                content,
                formattingFile = null,
                historyFile = changes,
                legacyUpdatedAt = true,
            ),
        )
    }

    private fun fileKey(file: File): Any? =
        Files.readAttributes(file.toPath(), BasicFileAttributes::class.java).fileKey()
}
