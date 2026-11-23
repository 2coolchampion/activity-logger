package io.github.twocoolchampion.activitylogger

import android.content.ContextWrapper
import java.io.File
import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.rules.TemporaryFolder
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BackupEngineTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun objectsCommitBeforeManifestAndRetryReusesCompletedObjects() {
        val (engine, drive, logs) = fixture()
        drive.failNextManifest = true
        assertThrows(IOException::class.java) { engine.backUp(logs, 1_000) }
        assertEquals(listOf("object", "object", "object"), drive.completedRoles)
        assertEquals(emptyList<BackupGeneration>(), engine.generations())

        val first = engine.backUp(logs, 2_000)
        val repeated = engine.backUp(logs, 3_000)

        assertEquals(first, repeated)
        assertEquals(listOf("object", "object", "object", "manifest"), drive.completedRoles)
        assertEquals(2, engine.generations().single().count)
    }

    @Test fun changedAndRevertedNotesKeepThreeGenerationsAndReusePayloads() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 1_000)
        val changed = logs.map { log ->
            if (log.text == null) log else log.copy(text = "A later note", updatedAtMillis = 1_100,
                changes = log.changes + NoteChange(2, 2, 1_100, "replace", 0, log.text, "A later note", 3_000L))
        }
        val second = engine.backUp(changed, 1_200)
        val third = engine.backUp(logs, 1_300)

        assertEquals(listOf(third.generationId, second.generationId, first.generationId), engine.generations().map { it.id })
        assertEquals(5, drive.completedRoles.count { it == "object" })
        assertEquals(3, drive.completedRoles.count { it == "manifest" })
    }

    @Test fun restoreValidatesAndStagesEveryPayloadBeforeActivation() {
        val (engine, _, logs) = fixture()
        engine.backUp(logs, 9_000)
        val restore = BackupEngine(engineDrive, folder.newFolder("restore-cache")) { error("No existing voice files") }
        var restored = false

        restore.restore(restore.generations().single()) { entries, audio ->
            assertEquals(logs.sortedBy(BackupLog::id), entries)
            assertArrayEquals(sample, File(audio, "voice-log.m4a").readBytes())
            restored = true
        }

        assertTrue(restored)
    }

    @Test fun corruptPayloadNeverActivatesRestore() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val recorded = drive.list("folder", role = "object").first { it.name.endsWith(".m4a") }
        drive.bodies[recorded.id] = byteArrayOf(0, 1, 2, 3)
        var activated = false
        val generation = engine.generations().single()

        assertThrows(IllegalArgumentException::class.java) {
            engine.restore(generation) { _, _ -> activated = true }
        }

        assertFalse(activated)
    }

    @Test fun manualBackupRecreatesAMissingPayloadAndOlderGenerationCanUseVerifiedReplacement() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        val original = engine.generations().single()
        val missing = drive.list("folder", role = "object").single { it.name.endsWith(".m4a") }
        drive.trash(missing.id)
        assertThrows(IllegalArgumentException::class.java) {
            engine.restore(original) { _, _ -> error("Restore must keep the local journal untouched") }
        }

        val repaired = engine.backUp(logs, 1_000)
        assertTrue(repaired.generationId != first.generationId)
        var activated = false
        engine.restore(original) { restored, audio ->
            assertEquals(logs.sortedBy(BackupLog::id), restored)
            assertArrayEquals(sample, File(audio, "voice-log.m4a").readBytes())
            activated = true
        }
        assertTrue(activated)
    }

    @Test fun generationsFromBothDestinationsRemainIndependentlyRestorable() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        drive.selectedFolder = "new-folder"
        val second = engine.backUp(logs, 1_000)
        val generations = engine.generations()
        assertEquals(listOf(second.generationId, first.generationId), generations.map { it.id })
        assertEquals(listOf("new-folder", "folder"), generations.map { it.folderId })
        for (generation in generations) {
            engine.restore(generation) { restored, audio ->
                assertEquals(logs.sortedBy(BackupLog::id), restored)
                assertArrayEquals(sample, File(audio, "voice-log.m4a").readBytes())
            }
        }
    }

    @Test fun modifiedLatestManifestCanBeReplacedWithoutDeletingIt() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        drive.bodies[first.generationId] = "{".toByteArray()

        val repaired = engine.backUp(logs, 1_000)

        assertTrue(repaired.generationId != first.generationId)
        assertEquals(2, engine.generations().size)
    }

    @Test fun legacyAndCurrentGenerationsStayIndependentlyRestorable() {
        val (engine, drive, _) = fixture()
        val note = BackupLog("legacy", 40, "UTC", text = "before", updatedAtMillis = 100)
        val legacy = folder.newFile("legacy.txt").apply { writeText("before") }
        val payload = drive.upload("folder", "object-${legacy.backupSha256()}.txt", "text/plain",
            legacy, mapOf("role" to "object"))
        val manifest = folder.newFile("legacy.json").apply {
            writeText("""{"format_version":1,"created_at_ms":120,"entries":[{
                "id":"legacy","kind":"text","created_at_ms":40,"updated_at_ms":100,"zone_id_at_capture":"UTC",
                "duration_ms":null,"interrupted":false,"payload":{"drive_id":"${payload.id}",
                "byte_count":6,"sha256":"${legacy.backupSha256()}"}}]}""")
        }
        val old = drive.upload("folder", "generation-old.json", "application/json", manifest, mapOf(
            "role" to "manifest", "sha256" to manifest.backupSha256(), "dateMillis" to "120", "entryCount" to "1",
        ))
        val original = drive.bodies.getValue(old.id).copyOf()
        val changes = listOf(
            NoteChange(1, 1, 100, "baseline", 0, "", "before", null),
            NoteChange(2, 2, 200, "delete", 0, "before", "", 3_000L),
        )
        val cleared = note.copy(text = "", updatedAtMillis = 200, draft = true, changes = changes)
        engine.backUp(listOf(cleared), 260)
        val (recent, earlier) = engine.generations()
        engine.restore(recent) { rows, _ -> assertEquals(listOf(cleared), rows) }
        engine.restore(earlier) { rows, _ -> assertEquals(listOf(note), rows) }
        assertArrayEquals(original, drive.bodies.getValue(old.id))
    }

    @Test fun databaseBackupRestoresContentFormattingAndLegacyProvenanceInAFreshJournal() {
        fun freshJournal(name: String): VoiceHistory {
            val root = folder.newFolder(name)
            val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
                override fun getFilesDir() = root
                override fun getDatabasePath(name: String) = File(root, name)
            }
            return VoiceHistory(context)
        }
        val source = freshJournal("source")
        val destination = freshJournal("destination")
        val drive = InMemoryDrive()
        val engine = BackupEngine(drive, folder.newFolder("cache"), source::audioFile)
        val audio = folder.newFolder("source-audio")
        File(audio, "voice.m4a").writeBytes(sample)
        source.restoreBackup(listOf(
            BackupLog("legacy", 10, "UTC", text = "old", updatedAtMillis = 100),
            BackupLog("voice", 5, "UTC", durationMillis = 2_000),
        ), audio)
        val editor = NoteEditor.new().copy(text = "abcd")
        source.saveNote(editor, false, 400)
        source.saveNote(editor.copy(text = "abc"), false, 500)
        source.saveNote(editor.copy(text = "abc", formatJson = """[["b",0,2]]"""), true, 600)
        val expected = source.backupEntries().sortedBy(BackupLog::id)
        engine.backUp(expected, 1_000)
        val generation = engine.generations().single()
        engine.restore(generation, destination::restoreBackup)
        assertEquals(expected, destination.backupEntries().sortedBy(BackupLog::id))
        assertEquals(listOf("baseline"), destination.noteChanges("legacy").map { it.kind })
        assertEquals(listOf("insert", "delete"), destination.noteChanges(editor.id).map { it.kind })
        assertEquals(500L, destination.getNote(editor.id)!!.updatedAtMillis)
        assertArrayEquals(sample, destination.audioFile("voice").readBytes())
        assertThrows(IllegalStateException::class.java) { engine.restore(generation, destination::restoreBackup) }
        assertEquals(expected, destination.backupEntries().sortedBy(BackupLog::id))
    }

    @Test fun invalidEditChainNeverActivatesEvenWithMatchingObjectChecksum() {
        val (engine, drive, logs) = fixture()
        val committed = engine.backUp(logs, 1_000)
        // Simulate a structurally valid archive whose checksummed edit refers to nonexistent text.
        val manifest = JSONObject(drive.bodies.getValue(committed.generationId).decodeToString())
        val chunk = manifest.getJSONArray("entries").getJSONObject(0).getJSONArray("edit_chunks").getJSONObject(0)
        val corrupt = JSONObject(drive.bodies.getValue(chunk.getString("drive_id")).decodeToString())
            .put("offset_utf16", 3).toString().toByteArray()
        val newObject = drive.replaceBody(chunk.getString("drive_id"), corrupt)
        chunk.put("sha256", newObject.sha256).put("byte_count", newObject.size)
        drive.replaceBody(committed.generationId, manifest.toString().toByteArray())
        var activated = false
        assertThrows(IllegalArgumentException::class.java) {
            engine.restore(engine.generations().single()) { _, _ -> activated = true }
        }
        assertFalse(activated)
    }

    @Test fun formattingAndEditsWhichUndoEachOtherStillNeedBackup() {
        val (_, _, logs) = fixture()
        val plain = logs.last()
        val formatted = plain.copy(formatJson = """[["b",0,2]]""")
        val changed = plain.copy(changes = plain.changes + listOf(
            NoteChange(2, 2, 300, "delete", 0, "A", "", 3_000L),
            NoteChange(3, 3, 300, "insert", 0, "", "A", 3_000L),
        ))
        val state = DriveBackupState(RuntimeEnvironment.getApplication())
        state.complete(BackupCommit("old", 300), DriveBackupState.fingerprints(listOf(plain)))
        assertEquals(1, state.countChanged(DriveBackupState.fingerprints(listOf(formatted))))
        assertEquals(1, state.countChanged(DriveBackupState.fingerprints(listOf(changed))))
    }

    @Test fun appendingAfterACompleteChunkReusesEarlierEditsAcrossGenerations() {
        val (engine, drive, _) = fixture()
        val changes = (1..512).map { index ->
            NoteChange(index, 1, index.toLong(), "insert", index - 1, "", "a", 3_000L)
        }
        val note = BackupLog("many", 0, "UTC", text = "a".repeat(512), updatedAtMillis = 512, changes = changes)
        engine.backUp(listOf(note), 1_000)
        val next = note.copy(text = note.text + "b", updatedAtMillis = 513,
            changes = changes + NoteChange(513, 1, 513, "insert", 512, "", "b", 3_000))
        engine.backUp(listOf(next), 2_000)
        assertEquals(2, drive.list("folder", role = "object").count { it.name.endsWith(".edits.jsonl") })
        engine.restore(engine.generations().first()) { restored, _ -> assertEquals(listOf(next), restored) }
    }

    @Test fun largeReplacementsAreSplitIntoRestorableChunks() {
        val (engine, drive, _) = fixture()
        val previous = "\u0001".repeat(MAX_NOTE_UTF8_BYTES / 2)
        val replacement = "\u0002".repeat(MAX_NOTE_UTF8_BYTES / 2)
        val changes = listOf(
            NoteChange(1, 1, 1, "insert", 0, "", previous, 3_000),
            NoteChange(2, 2, 2, "replace", 0, previous, replacement, 3_000),
            NoteChange(3, 2, 3, "replace", 0, replacement, previous, 3_000),
            NoteChange(4, 2, 4, "replace", 0, previous, replacement, 3_000),
        )
        val note = BackupLog("large", 0, "UTC", text = replacement, updatedAtMillis = 4, changes = changes)
        engine.backUp(listOf(note), 1_000)
        val editObjects = drive.list("folder", role = "object").filter { it.name.endsWith(".edits.jsonl") }
        assertEquals(2, editObjects.size)
        assertTrue(editObjects.all { it.size <= MAX_EDIT_CHUNK_BYTES })
        engine.restore(engine.generations().single()) { restored, _ -> assertEquals(listOf(note), restored) }
    }

    private val sample = byteArrayOf(8, 17, 29, 4)
    private lateinit var engineDrive: InMemoryDrive

    private fun fixture(): Triple<BackupEngine, InMemoryDrive, List<BackupLog>> {
        val voice = folder.newFile("voice-log.m4a").apply { writeBytes(sample) }
        val drive = InMemoryDrive()
        engineDrive = drive
        val engine = BackupEngine(drive, folder.newFolder("cache")) { voice }
        val logs = listOf(
            BackupLog("voice-log", 10, "Europe/Budapest", 2_000, true),
            BackupLog("note-log", 130, "Europe/Budapest", text = "A quiet afternoon ☀", updatedAtMillis = 300,
                changes = listOf(NoteChange(1, 1, 300, "insert", 0, "", "A quiet afternoon ☀", 3_000L))),
        )
        return Triple(engine, drive, logs)
    }

    private class InMemoryDrive : BackupRemote {
        private val files = mutableListOf<RemoteBackupFile>()
        val bodies = mutableMapOf<String, ByteArray>()
        val completedRoles = mutableListOf<String>()
        var failNextManifest = false

        var selectedFolder = "folder"

        override fun folder(create: Boolean) = selectedFolder

        override fun backupLocations(): Map<String, String> = mapOf("folder" to "First folder", "new-folder" to "Second folder")

        fun replaceBody(id: String, bytes: ByteArray): RemoteBackupFile {
            val index = files.indexOfFirst { it.id == id }
            val prior = files[index]
            val checksum = sha256(bytes.inputStream())
            bodies[id] = bytes
            return prior.copy(size = bytes.size.toLong(), sha256 = checksum,
                properties = prior.properties + ("sha256" to checksum)).also { files[index] = it }
        }

        fun trash(id: String) {
            val index = files.indexOfFirst { it.id == id }
            files[index] = files[index].copy(trashed = true)
        }

        override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> =
            files.filter { !it.trashed && parent in it.parents && (name == null || name == it.name) &&
                (role == null || role == it.properties["role"]) }

        override fun metadata(id: String): RemoteBackupFile = files.first { it.id == id }

        override fun upload(
            parent: String,
            name: String,
            mime: String,
            file: File,
            properties: Map<String, String>,
        ): RemoteBackupFile {
            val role = properties.getValue("role")
            if (role == "manifest" && failNextManifest) {
                failNextManifest = false
                throw IOException("simulated partial backup")
            }
            return RemoteBackupFile(
                "file-${files.size}", name, file.length(), file.backupSha256(),
                parents = listOf(parent), properties = properties,
            ).also {
                files.add(it)
                bodies[it.id] = file.readBytes()
                completedRoles.add(role)
            }
        }

        override fun download(id: String, destination: File, maximumBytes: Long) {
            val bytes = bodies.getValue(id)
            require(bytes.size <= maximumBytes)
            destination.writeBytes(bytes)
        }
    }
}
