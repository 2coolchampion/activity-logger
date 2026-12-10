package io.github.twocoolchampion.activitylogger

import android.content.ContextWrapper
import java.io.File
import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BackupEngineTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun objectsCommitBeforeManifestAndRetryReusesCompletedObjects() {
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

    @Test
    fun changedAndRevertedNotesKeepThreeGenerationsAndReusePayloads() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 1_000)
        val changed =
            logs.map { log ->
                if (log.text == null) log
                else
                    log.copy(
                        text = "A later note",
                        updatedAtMillis = 1_100,
                        changes =
                            log.changes +
                                NoteChange(
                                    2,
                                    2,
                                    1_100,
                                    "replace",
                                    0,
                                    log.text,
                                    "A later note",
                                    3_000L,
                                ),
                    )
            }
        val second = engine.backUp(changed, 1_200)
        val third = engine.backUp(logs, 1_300)

        assertEquals(
            listOf(third.generationId, second.generationId, first.generationId),
            engine.generations().map { it.id },
        )
        assertEquals(5, drive.completedRoles.count { it == "object" })
        assertEquals(3, drive.completedRoles.count { it == "manifest" })
    }

    @Test
    fun restoreValidatesAndStagesEveryPayloadBeforeActivation() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 9_000)
        val stage = folder.newFolder()
        val probeFiles = mutableListOf<File>()
        val restore =
            BackupEngine(
                drive,
                folder.newFolder("restore-cache"),
                audioFile = { error("No existing voice files") },
                verifyRecording = { file ->
                    probeFiles.add(file)
                    expectTestRecording(file)
                },
            )
        val journal = restore.restore(restore.generations().single(), stage)
        val audio = File(stage, "recordings/voice-log.m4a")

        assertEquals(logs.sortedBy(BackupLog::id), journal.materialize())
        assertArrayEquals(sample, audio.readBytes())
        assertEquals(listOf(audio), probeFiles)
    }

    @Test
    fun corruptPayloadNeverActivatesRestore() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val recorded = drive.list("folder", role = "object").first { it.name.endsWith(".m4a") }
        drive.bodies[recorded.id] = byteArrayOf(0, 1, 2, 3)
        val generation = engine.generations().single()
        val destination = freshJournal("corrupt-payload-destination")
        assertThrows(IllegalArgumentException::class.java) {
            destination.restoreFrom { stage -> engine.restore(generation, stage) }
        }
        assertTrue(destination.backupEntries().isEmpty())
    }

    @Test
    fun restoreIntoAnEmptyStagingJournalQueuesOnlySavedTextAndInvalidatesItsCheckpoint() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val generation = engine.generations().single()
        val recording = drive.list("folder", role = "object").single { it.name.endsWith(".m4a") }
        val destination = freshJournal("stage-restore-destination", enableCloudSync = true)
        val stage = checkNotNull(destination.migrationStage)
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        destination.startMigrationUpload(
            destination.textMigrationCheckpoint().preview().checkpointId,
            connection,
        )
        val emptyCheckpoint = checkNotNull(destination.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(emptyCheckpoint))

        drive.bodies[recording.id] = byteArrayOf(0, 1, 2, 3)
        assertThrows(IllegalArgumentException::class.java) {
            destination.restoreFrom { directory -> engine.restore(generation, directory) }
        }
        assertTrue(destination.backupEntries().isEmpty())
        assertEquals(emptyCheckpoint.manifest, checkNotNull(stage.status()).manifest)
        assertNull(stage.nextBatch())

        drive.bodies[recording.id] = sample
        destination.restoreFrom { directory -> engine.restore(generation, directory) }
        val restored = destination.textMigrationCheckpoint().preview().notes.single()
        assertEquals("note-log", restored.log.id)
        assertEquals(logs.single { it.id == "note-log" }.changes, restored.changes)
        assertArrayEquals(sample, destination.audioFile("voice-log").readBytes())
        assertTrue(checkNotNull(stage.status()).pending)
        assertNull(checkNotNull(stage.status()).manifest)
        assertFalse(stage.recordVerification(emptyCheckpoint))

        val restoredBatch = checkNotNull(stage.nextBatch())
        assertEquals(
            restored.stageJson().toString(),
            JSONObject(restoredBatch.body).getString("part"),
        )
        stage.acknowledge(restoredBatch)
        assertNull(stage.nextBatch())
        assertEquals(1L, checkNotNull(destination.stagedMigrationCheckpoint()).sequence)
    }

    @Test
    fun manualBackupRecreatesAMissingPayloadAndOlderGenerationCanUseVerifiedReplacement() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        val original = engine.generations().single()
        val missing = drive.list("folder", role = "object").single { it.name.endsWith(".m4a") }
        drive.trash(missing.id)
        assertThrows(IllegalArgumentException::class.java) {
            engine.restore(original, folder.newFolder())
        }

        val repaired = engine.backUp(logs, 1_000)
        assertTrue(repaired.generationId != first.generationId)
        val stage = folder.newFolder()
        val restored = engine.restore(original, stage)
        assertEquals(logs.sortedBy(BackupLog::id), restored.materialize())
        assertArrayEquals(sample, File(stage, "recordings/voice-log.m4a").readBytes())
    }

    @Test
    fun freshRestoreDownloadsTheVerifiedReplacementOnlyOnceWhenDriveOmitsItsChecksum() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val earlier = engine.generations().single()
        val missing = drive.list("folder", role = "object").single { it.name.endsWith(".m4a") }
        drive.remove(missing.id)
        engine.backUp(logs, 1_000)
        val replacement = drive.list("folder", role = "object").single { it.name == missing.name }
        drive.omitServerSha256(replacement.id)
        drive.downloads.clear()

        val uploadCache = File(folder.root, "cache-not-created-on-fresh-install")
        val restore =
            BackupEngine(
                drive,
                uploadCache,
                { error("Restore must not read local recordings") },
                ::expectTestRecording,
            )
        val stage = folder.newFolder()
        val restored = restore.restore(earlier, stage)

        assertEquals(logs.sortedBy(BackupLog::id), restored.materialize())
        val restoredRecording = File(stage, "recordings/voice-log.m4a")
        assertArrayEquals(sample, restoredRecording.readBytes())
        assertEquals(
            listOf(replacement.id to restoredRecording),
            drive.downloads.filter { it.first == replacement.id },
        )
        assertFalse(uploadCache.exists())
    }

    @Test
    fun restoreCanRecoverFromAnOriginalWithStaleChecksumMetadata() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val earlier = engine.generations().single()
        val original = drive.list("folder", role = "object").single { it.name.endsWith(".m4a") }
        val corrupted = sample.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }
        // Repair the known-bad file, then simulate stale metadata returned during the restore.
        drive.replaceBody(original.id, corrupted)
        engine.backUp(logs, 1_000)
        drive.omitServerSha256(original.id)
        drive.downloads.clear()
        val replacement =
            drive.list("folder", role = "object").single {
                it.name == original.name && it.id != original.id
            }

        val stage = folder.newFolder()
        engine.restore(earlier, stage)
        val restoredRecording = File(stage, "recordings/voice-log.m4a")
        assertArrayEquals(sample, restoredRecording.readBytes())
        assertEquals(
            listOf(original.id, replacement.id),
            drive.downloads.filter { it.second == restoredRecording }.map { it.first },
        )
    }

    @Test
    fun generationsFromBothDestinationsRemainIndependentlyRestorable() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        drive.selectedFolder = "new-folder"
        val second = engine.backUp(logs, 1_000)
        val generations = engine.generations()
        assertEquals(listOf(second.generationId, first.generationId), generations.map { it.id })
        assertEquals(listOf("new-folder", "folder"), generations.map { it.folderId })
        for (generation in generations) {
            val stage = folder.newFolder()
            val restored = engine.restore(generation, stage)
            assertEquals(logs.sortedBy(BackupLog::id), restored.materialize())
            assertArrayEquals(sample, File(stage, "recordings/voice-log.m4a").readBytes())
        }
    }

    @Test
    fun modifiedLatestManifestCanBeReplacedWithoutDeletingIt() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 500)
        drive.bodies[first.generationId] = "{".toByteArray()

        val repaired = engine.backUp(logs, 1_000)

        assertTrue(repaired.generationId != first.generationId)
        assertEquals(2, engine.generations().size)
    }

    @Test
    fun legacyAndCurrentGenerationsStayIndependentlyRestorable() {
        val (engine, drive, _) = fixture()
        val note = BackupLog("legacy", 40, "UTC", text = "before", updatedAtMillis = 100)
        val legacy = folder.newFile("legacy.txt").apply { writeText("before") }
        val payload =
            drive.upload(
                "folder",
                "object-${legacy.backupSha256()}.txt",
                "text/plain",
                legacy,
                mapOf("role" to "object"),
            )
        val manifest =
            folder.newFile("legacy.json").apply {
                writeText(
                    """{"format_version":1,"created_at_ms":120,"entries":[{
                "id":"legacy","kind":"text","created_at_ms":40,"updated_at_ms":100,"zone_id_at_capture":"UTC",
                "duration_ms":null,"interrupted":false,"payload":{"drive_id":"${payload.id}",
                "byte_count":6,"sha256":"${legacy.backupSha256()}"}}]}"""
                )
            }
        val old =
            drive.upload(
                "folder",
                "generation-old.json",
                "application/json",
                manifest,
                mapOf(
                    "role" to "manifest",
                    "sha256" to manifest.backupSha256(),
                    "dateMillis" to "120",
                    "entryCount" to "1",
                ),
            )
        val original = drive.bodies.getValue(old.id).copyOf()
        val changes =
            listOf(
                NoteChange(1, 1, 100, "baseline", 0, "", "before", null),
                NoteChange(2, 2, 200, "delete", 0, "before", "", 3_000L),
            )
        val cleared = note.copy(text = "", updatedAtMillis = 200, draft = true, changes = changes)
        engine.backUp(listOf(cleared), 260)
        val (recent, earlier) = engine.generations()
        assertEquals(listOf(cleared), engine.restore(recent, folder.newFolder()).materialize())
        val legacyJournal = engine.restore(earlier, folder.newFolder())
        val legacyBaseline = NoteChange.baseline("before", 100)
        assertEquals(
            listOf(note.copy(changes = listOf(legacyBaseline))),
            legacyJournal.materialize(),
        )
        assertTrue(legacyJournal.logs.single().note!!.legacyUpdatedAt)
        assertArrayEquals(original, drive.bodies.getValue(old.id))
    }

    @Test
    fun oldSyntheticWalkBackupRestoresTheOriginalNoteIdentity() {
        val (engine, drive, _) = fixture()
        val payload = folder.newFile("old-walk.txt").apply { writeText("Walked 5 minutes.") }
        drive.upload("folder", "old-walk.txt", "text/plain", payload, mapOf("role" to "object"))
        val manifest =
            folder.newFile("old-walk-backup.json").apply {
                checkNotNull(
                        BackupEngineTest::class.java.getResourceAsStream("/old-walk-backup.json")
                    )
                    .use { writeBytes(it.readBytes()) }
            }
        drive.upload(
            "folder",
            "generation-old-walk.json",
            "application/json",
            manifest,
            mapOf(
                "role" to "manifest",
                "sha256" to manifest.backupSha256(),
                "dateMillis" to "120",
                "entryCount" to "1",
            ),
        )
        val destination = freshJournal("old-walk-restore")
        destination.restoreFrom { stage -> engine.restore(engine.generations().single(), stage) }
        val restored = destination.backupEntries().single()
        assertEquals("53936038-ddef-4be2-aba0-fd09a7440a7d", restored.id)
        assertEquals("Walked 5 minutes.", restored.text)
    }

    @Test
    fun databaseBackupRestoresContentFormattingAndLegacyProvenanceInAFreshJournal() {
        val source = freshJournal("source")
        val destination = freshJournal("destination")
        val drive = InMemoryDrive()
        val originalVoice = folder.newFile("original-voice.m4a").apply { writeBytes(sample) }
        val bootstrap =
            BackupEngine(
                drive,
                folder.newFolder("bootstrap-cache"),
                { originalVoice },
                ::expectTestRecording,
            )
        bootstrap.backUp(
            listOf(
                BackupLog(
                    "legacy",
                    10,
                    "UTC",
                    text = "old",
                    updatedAtMillis = 100,
                    changes = listOf(NoteChange.baseline("old", 100)),
                ),
                BackupLog("voice", 5, "UTC", durationMillis = 500),
            ),
            200,
        )
        source.restoreFrom { stage -> bootstrap.restore(bootstrap.generations().single(), stage) }
        val engine =
            BackupEngine(drive, folder.newFolder("cache"), source::audioFile, ::expectTestRecording)
        val editor = NoteEditor.new().copy(text = "abcd")
        source.saveFixtureNote(editor, false, 400)
        source.saveFixtureNote(editor.copy(text = "abc"), false, 500)
        source.saveFixtureNote(editor.copy(text = "abc", formatJson = """[["b",0,2]]"""), true, 600)
        val expected = source.backupEntries().sortedBy(BackupLog::id)
        engine.backUp(expected, 1_000)
        val generation = engine.generations().first()
        destination.restoreFrom { stage -> engine.restore(generation, stage) }
        assertEquals(expected, destination.backupEntries().sortedBy(BackupLog::id))
        assertEquals(listOf("baseline"), destination.noteChanges("legacy").map { it.kind })
        assertEquals(listOf("insert", "delete"), destination.noteChanges(editor.id).map { it.kind })
        assertEquals(500L, destination.getNote(editor.id)!!.updatedAtMillis)
        assertArrayEquals(sample, destination.audioFile("voice").readBytes())
        assertThrows(IllegalStateException::class.java) {
            destination.restoreFrom { stage -> engine.restore(generation, stage) }
        }
        assertEquals(expected, destination.backupEntries().sortedBy(BackupLog::id))
    }

    @Test
    fun driveV2RestoresV5JournalContentWithoutAttribution() {
        val source = freshJournal("v5-source", enableCloudSync = true)
        val voice =
            BackupLog("recording", 500, "Europe/Zagreb", durationMillis = 500, interrupted = true)
        source.restoreFrom { stage ->
            File(stage, "recordings/${voice.id}.m4a").writeBytes(sample)
            StagedJournal(listOf(StagedLog(voice)))
        }

        val noteId = "agent-note"
        val createdText = "Walk 👋"
        val agentText = "Walk 👋 outside"
        val phoneText = "Walk 👋 indoors"
        val formatting = """[["b",0,4],["i",8,15]]"""
        val creator =
            SyncedNoteProvenance(
                connectionId = "creation-connection",
                clientName = "Creation client",
                label = "Creation device",
                createdAtMillis = 1_000,
                sourceCreatedAtMillis = null,
                acceptedAtMillis = 1_500,
                captureZone = "Europe/Zagreb",
            )
        val editor =
            creator.copy(
                connectionId = "editing-connection",
                clientName = "Editing client",
                label = "Editing device",
                acceptedAtMillis = 2_500,
                editedAtMillis = 2_000,
            )
        val create =
            SyncedChange(
                noteId,
                1,
                createdText,
                deleted = false,
                hasMigrationPayload = false,
                creator,
            )
        val edit = create.copy(revision = 2, text = agentText, provenance = editor)
        assertEquals(
            2,
            source.applyPulledChanges(null, SyncedChangesPage(listOf(create, edit), null, false)),
        )
        val phoneEditor =
            NoteEditor.from(checkNotNull(source.getNote(noteId)))
                .copy(text = phoneText, formatJson = formatting)
        assertEquals(
            phoneText,
            source.saveNote(phoneEditor, publishDraft = true, atMillis = 3_000).note?.text,
        )

        val sourceNote = checkNotNull(source.getNote(noteId))
        assertEquals(creator.label, sourceNote.createdByLabel)
        assertEquals(creator.clientName, sourceNote.createdByClient)
        assertEquals(creator.connectionId, sourceNote.createdByConnection)
        assertEquals(creator.acceptedAtMillis, sourceNote.acceptedAtMillis)
        assertEquals(2L, sourceNote.syncedRevision)
        val sourceChanges = source.noteChanges(noteId)
        assertEquals(
            listOf(creator.label, editor.label, null),
            sourceChanges.map { it.authorLabel },
        )
        assertEquals(
            listOf(creator.clientName, editor.clientName, null),
            sourceChanges.map { it.authorClient },
        )
        assertEquals(
            listOf(creator.connectionId, editor.connectionId, null),
            sourceChanges.map { it.authorConnection },
        )

        val drive = InMemoryDrive()
        val backup =
            BackupEngine(
                drive,
                folder.newFolder("v5-backup"),
                source::audioFile,
                ::expectTestRecording,
            )
        val commit = backup.backUp(source.backupEntries(), 4_000)
        val manifest = JSONObject(drive.bodies.getValue(commit.generationId).decodeToString())
        assertEquals(2, manifest.getInt("format_version"))
        val archivedNote = manifest.getJSONArray("entries").getJSONObject(0)
        assertEquals(noteId, archivedNote.getString("id"))
        for (field in
            listOf(
                "created_by_label",
                "created_by_client",
                "created_by_connection",
                "accepted_at_ms",
                "synced_revision",
            )) {
            assertFalse(field, archivedNote.has(field))
        }
        val editChunk =
            archivedNote.getJSONArray("edit_chunks").getJSONObject(0).getString("drive_id")
        val archivedEdits =
            drive.bodies
                .getValue(editChunk)
                .decodeToString()
                .lineSequence()
                .filter { it.isNotBlank() }
                .map { JSONObject(it) }
                .toList()
        assertEquals(3, archivedEdits.size)
        for (archivedEdit in archivedEdits) {
            for (field in listOf("author_label", "author_client", "author_connection")) {
                assertFalse(field, archivedEdit.has(field))
            }
        }

        val destination = freshJournal("v5-destination")
        assertTrue(destination.journalSnapshot().isEmpty())
        val restore =
            BackupEngine(
                drive,
                folder.newFolder("v5-restore"),
                destination::audioFile,
                ::expectTestRecording,
            )
        destination.restoreFrom { stage -> restore.restore(restore.generations().single(), stage) }
        assertEquals(
            sourceNote.copy(
                createdByLabel = null,
                createdByClient = null,
                createdByConnection = null,
                acceptedAtMillis = null,
                syncedRevision = null,
            ),
            destination.getNote(noteId),
        )
        assertEquals(phoneText, destination.getNote(noteId)?.text)
        assertEquals(formatting, destination.getNote(noteId)?.formatJson)

        val restoredChanges = destination.noteChanges(noteId)
        assertEquals(
            sourceChanges.map {
                it.copy(authorLabel = null, authorClient = null, authorConnection = null)
            },
            restoredChanges,
        )
        val replay = NoteReplay(restoredChanges)
        assertEquals("", replay.seek(0).text)
        assertEquals(createdText, replay.seek(300).text)
        assertEquals(agentText, replay.seek(1_300).text)
        assertEquals(phoneText, replay.seek(replay.durationMillis).text)
        assertEquals(createdText, replay.seek(300).text)
        assertEquals(voice, destination.backupEntries().single { it.id == voice.id })
        assertArrayEquals(sample, destination.audioFile(voice.id).readBytes())
        source.close()
        destination.close()
    }

    @Test
    fun invalidEditChainNeverActivatesEvenWithMatchingObjectChecksum() {
        val (engine, drive, logs) = fixture()
        val committed = engine.backUp(logs, 1_000)
        // Simulate a structurally valid archive whose checksummed edit refers to nonexistent text.
        val manifest = JSONObject(drive.bodies.getValue(committed.generationId).decodeToString())
        val chunk =
            manifest
                .getJSONArray("entries")
                .getJSONObject(0)
                .getJSONArray("edit_chunks")
                .getJSONObject(0)
        val corrupt =
            JSONObject(drive.bodies.getValue(chunk.getString("drive_id")).decodeToString())
                .put("offset_utf16", 3)
                .toString()
                .toByteArray()
        val newObject = drive.replaceBody(chunk.getString("drive_id"), corrupt)
        chunk.put("sha256", newObject.sha256).put("byte_count", newObject.size)
        drive.replaceBody(committed.generationId, manifest.toString().toByteArray())
        val destination = freshJournal("corrupt-history-destination")
        assertThrows(IllegalArgumentException::class.java) {
            destination.restoreFrom { stage ->
                engine.restore(engine.generations().single(), stage)
            }
        }
        assertTrue(destination.backupEntries().isEmpty())
    }

    @Test
    fun formattingAndEditsWhichUndoEachOtherStillNeedBackup() {
        val (_, _, logs) = fixture()
        val plain = logs.last()
        val formatted = plain.copy(formatJson = """[["b",0,2]]""")
        val changed =
            plain.copy(
                changes =
                    plain.changes +
                        listOf(
                            NoteChange(2, 2, 300, "delete", 0, "A", "", 3_000L),
                            NoteChange(3, 3, 300, "insert", 0, "", "A", 3_000L),
                        )
            )
        val state = DriveBackupState(RuntimeEnvironment.getApplication())
        state.complete(BackupCommit("old", 300), DriveBackupState.fingerprints(listOf(plain)))
        assertEquals(1, state.countChanged(DriveBackupState.fingerprints(listOf(formatted))))
        assertEquals(1, state.countChanged(DriveBackupState.fingerprints(listOf(changed))))
    }

    @Test
    fun appendingAfterACompleteChunkReusesEarlierEditsAcrossGenerations() {
        val (engine, drive, _) = fixture()
        val changes =
            (1..512).map { index ->
                NoteChange(index, 1, index.toLong(), "insert", index - 1, "", "a", 3_000L)
            }
        val note =
            BackupLog(
                "many",
                0,
                "UTC",
                text = "a".repeat(512),
                updatedAtMillis = 512,
                changes = changes,
            )
        engine.backUp(listOf(note), 1_000)
        val next =
            note.copy(
                text = note.text + "b",
                updatedAtMillis = 513,
                changes = changes + NoteChange(513, 1, 513, "insert", 512, "", "b", 3_000),
            )
        engine.backUp(listOf(next), 2_000)
        assertEquals(
            2,
            drive.list("folder", role = "object").count { it.name.endsWith(".edits.jsonl") },
        )
        val restored = engine.restore(engine.generations().first(), folder.newFolder())
        assertEquals(listOf(next), restored.materialize())
    }

    @Test
    fun largeReplacementsAreSplitIntoRestorableChunks() {
        val (engine, drive, _) = fixture()
        val previous = "\u0001".repeat(MAX_NOTE_UTF8_BYTES / 2)
        val replacement = "\u0002".repeat(MAX_NOTE_UTF8_BYTES / 2)
        val changes =
            listOf(
                NoteChange(1, 1, 1, "insert", 0, "", previous, 3_000),
                NoteChange(2, 2, 2, "replace", 0, previous, replacement, 3_000),
                NoteChange(3, 2, 3, "replace", 0, replacement, previous, 3_000),
                NoteChange(4, 2, 4, "replace", 0, previous, replacement, 3_000),
            )
        val note =
            BackupLog("large", 0, "UTC", text = replacement, updatedAtMillis = 4, changes = changes)
        engine.backUp(listOf(note), 1_000)
        val editObjects =
            drive.list("folder", role = "object").filter { it.name.endsWith(".edits.jsonl") }
        assertEquals(2, editObjects.size)
        assertTrue(editObjects.all { it.size <= MAX_EDIT_CHUNK_BYTES })
        val restored = engine.restore(engine.generations().single(), folder.newFolder())
        assertEquals(listOf(note), restored.materialize())
    }

    @Test
    fun multipleNotesRestoreOffsetsAcrossChunksAndRejectCorruptionInTheLastChunk() {
        val (engine, drive, _) = fixture()
        fun note(id: String): BackupLog {
            val initial = "a👋aa $id"
            val offset = if (id == "first") 4 else 3
            val changes = buildList {
                add(NoteChange(1, 1, 1, "insert", 0, "", initial, 3_000))
                for (sequence in 2..(EDITS_PER_CHUNK * 2 + 3)) {
                    val insert = sequence % 2 == 0
                    add(
                        NoteChange(
                            sequence,
                            sequence,
                            sequence.toLong(),
                            if (insert) "insert" else "delete",
                            offset,
                            if (insert) "" else "a",
                            if (insert) "a" else "",
                            3_000,
                        )
                    )
                }
            }
            return BackupLog(
                id,
                0,
                "UTC",
                text = initial,
                updatedAtMillis = changes.last().atMillis,
                changes = changes,
            )
        }
        val notes = listOf(note("first"), note("second"))
        val commit = engine.backUp(notes, 1_000)
        val generation = engine.generations().single()
        val destination = freshJournal("streamed-destination")
        destination.restoreFrom { stage -> engine.restore(generation, stage) }
        assertEquals(notes, destination.backupEntries().sortedBy(BackupLog::id))
        assertEquals(4, destination.noteChanges("first")[EDITS_PER_CHUNK].offset)

        val manifest = JSONObject(drive.bodies.getValue(commit.generationId).decodeToString())
        val chunks = manifest.getJSONArray("entries").getJSONObject(1).getJSONArray("edit_chunks")
        assertEquals(3, chunks.length())
        val finalChunk = chunks.getJSONObject(chunks.length() - 1)
        val objectId = finalChunk.getString("drive_id")
        val lines =
            drive.bodies.getValue(objectId).decodeToString().trimEnd().lines().toMutableList()
        lines[lines.lastIndex] = JSONObject(lines.last()).put("offset_utf16", 100).toString()
        val invalid = drive.replaceBody(objectId, (lines.joinToString("\n") + "\n").toByteArray())
        finalChunk.put("sha256", invalid.sha256).put("byte_count", invalid.size)
        drive.replaceBody(commit.generationId, manifest.toString().toByteArray())

        val emptyDestination = freshJournal("late-corruption-destination")
        val error =
            assertThrows(IllegalArgumentException::class.java) {
                emptyDestination.restoreFrom { stage -> engine.restore(generation, stage) }
            }
        assertEquals("A note edit does not match the text it changes.", error.message)
        assertTrue(emptyDestination.backupEntries().isEmpty())
    }

    @Test
    fun aChecksummedRecordingRejectedByTheProbeNeverActivates() {
        val (_, drive, _) = fixture()
        val invalidRecording =
            folder.newFile("invalid.m4a").apply { writeText("This recording has no audio.") }
        val engine =
            BackupEngine(
                drive,
                folder.newFolder("invalid-backup"),
                { invalidRecording },
                ::expectTestRecording,
            )
        engine.backUp(listOf(BackupLog("invalid", 20, "UTC", durationMillis = 500)), 1_000)

        val destination = freshJournal("unplayable-destination")
        assertThrows(IllegalArgumentException::class.java) {
            destination.restoreFrom { stage ->
                engine.restore(engine.generations().single(), stage)
            }
        }
        assertTrue(destination.backupEntries().isEmpty())
        assertFalse(destination.audioFile("invalid").exists())
    }

    private fun StagedJournal.materialize(): List<BackupLog> =
        logs.map { entry ->
            val note = entry.note
            if (note == null) entry.metadata
            else
                entry.metadata.copy(
                    text = note.text(),
                    formatJson = note.formatJson(),
                    changes = buildList { note.forEachChange(::add) },
                )
        }

    private fun freshJournal(name: String, enableCloudSync: Boolean = false): VoiceHistory {
        val root = folder.newFolder(name)
        val context =
            object : ContextWrapper(RuntimeEnvironment.getApplication()) {
                override fun getFilesDir() = root

                override fun getDatabasePath(name: String) = File(root, name)
            }
        return VoiceHistory(context, enableCloudSync = enableCloudSync)
    }

    // Android probing is exercised on device. These tests verify the engine invokes the probe
    // on the bytes it downloaded and never installs a generation rejected by the probe.
    private fun expectTestRecording(file: File) {
        require(file.readBytes().contentEquals(sample)) {
            "The test recording did not pass audio verification."
        }
    }

    private val sample by lazy {
        checkNotNull(javaClass.getResourceAsStream("/restore-tone.m4a")).use { it.readBytes() }
    }

    private fun fixture(): Triple<BackupEngine, InMemoryDrive, List<BackupLog>> {
        val voice = folder.newFile("voice-log.m4a").apply { writeBytes(sample) }
        val drive = InMemoryDrive()
        val engine =
            BackupEngine(drive, folder.newFolder("cache"), { voice }, ::expectTestRecording)
        val logs =
            listOf(
                BackupLog("voice-log", 10, "Europe/Budapest", 500, true),
                BackupLog(
                    "note-log",
                    130,
                    "Europe/Budapest",
                    text = "A quiet afternoon ☀",
                    updatedAtMillis = 300,
                    changes =
                        listOf(
                            NoteChange(1, 1, 300, "insert", 0, "", "A quiet afternoon ☀", 3_000L)
                        ),
                ),
            )
        return Triple(engine, drive, logs)
    }

    private class InMemoryDrive : BackupRemote {
        private val files = mutableListOf<RemoteBackupFile>()
        val bodies = mutableMapOf<String, ByteArray>()
        val completedRoles = mutableListOf<String>()
        val downloads = mutableListOf<Pair<String, File>>()
        private var nextId = 0
        var failNextManifest = false

        var selectedFolder = "folder"

        override fun folder(create: Boolean) = selectedFolder

        override fun backupLocations(): Map<String, String> =
            mapOf("folder" to "First folder", "new-folder" to "Second folder")

        fun replaceBody(id: String, bytes: ByteArray): RemoteBackupFile {
            val index = files.indexOfFirst { it.id == id }
            val prior = files[index]
            val checksum = sha256(bytes.inputStream())
            bodies[id] = bytes
            return prior
                .copy(
                    size = bytes.size.toLong(),
                    sha256 = checksum,
                    properties = prior.properties + ("sha256" to checksum),
                )
                .also { files[index] = it }
        }

        fun trash(id: String) {
            val index = files.indexOfFirst { it.id == id }
            files[index] = files[index].copy(trashed = true)
        }

        fun remove(id: String) {
            files.removeAll { it.id == id }
            bodies.remove(id)
        }

        fun omitServerSha256(id: String) {
            val index = files.indexOfFirst { it.id == id }
            files[index] = files[index].copy(sha256 = null)
        }

        override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> =
            files.filter {
                !it.trashed &&
                    parent in it.parents &&
                    (name == null || name == it.name) &&
                    (role == null || role == it.properties["role"])
            }

        override fun metadata(id: String): RemoteBackupFile =
            files.firstOrNull { it.id == id } ?: throw DriveResponseException(404)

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
                    "file-${nextId++}",
                    name,
                    file.length(),
                    file.backupSha256(),
                    parents = listOf(parent),
                    properties = properties,
                )
                .also {
                    files.add(it)
                    bodies[it.id] = file.readBytes()
                    completedRoles.add(role)
                }
        }

        override fun download(id: String, destination: File, maximumBytes: Long) {
            downloads.add(id to destination)
            val bytes = bodies[id] ?: throw DriveResponseException(404)
            require(bytes.size <= maximumBytes)
            destination.writeBytes(bytes)
        }
    }
}
