package io.github.twocoolchampion.activitylogger

import android.content.ContextWrapper
import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.io.IOException
import java.time.ZoneId
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
class CloudSyncTest {
    @get:Rule val folder = TemporaryFolder()

    private val validKey = "a".repeat(64)

    @Test
    fun `stagingConnection accepts only the production HTTPS origin`() {
        val production = stagingConnection(PRODUCTION_ORIGIN, validKey)
        assertNotNull(production)
        assertEquals(PRODUCTION_ORIGIN, production?.origin)

        val normalized = stagingConnection("$PRODUCTION_ORIGIN:443/", validKey)
        assertEquals(PRODUCTION_ORIGIN, normalized?.origin)

        assertNull(stagingConnection("http://activity-logger-agent-access.franvidicek.workers.dev", validKey))
        assertNull(stagingConnection("$PRODUCTION_ORIGIN:8443", validKey))
        assertNull(stagingConnection("https://other.workers.dev", validKey))
        assertNull(stagingConnection(PRODUCTION_ORIGIN, "not-a-hex-key"))
        assertNull(stagingConnection("https://127.0.0.1:8787", validKey))
        assertNull(stagingConnection("http://127.0.0.1:8787", validKey))
    }

    @Test
    fun `CloudSync stays idle before activation and syncs live batches after activation`() {
        val history = freshCloudJournal("live-sync")
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        assertEquals(CloudSyncOutcome.IDLE, CloudSync.syncNow(history) { error("Client should not be used while unconnected") })

        val note = NoteEditor("note-1", "Initial cloud note", 1_000L, "UTC", draft = false)
        assertTrue(history.saveNote(note, done = true, atMillis = 2_000L))
        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")

        // Unactivated private staging is explicit and must not auto-sync in the background.
        assertFalse(CloudSync.needsBackgroundWork(stage.status()))
        assertEquals(CloudSyncOutcome.IDLE, CloudSync.syncNow(history) { error("Client should not be used before activation") })

        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)

        val later = NoteEditor("note-2", "Saved while activation was pending", 3_000L, "UTC", draft = false)
        assertTrue(history.saveNote(later, done = true, atMillis = 4_000L))
        assertTrue(CloudSync.needsBackgroundWork(stage.status()))

        val cursor = "22222222-2222-4222-8222-222222222222"
        val sent = mutableListOf<Pair<Long, Boolean>>()
        val client = FakeCloudSyncClient(
            connection = connection,
            onReconcileActivation = { expected, _ ->
                assertEquals(checkpoint, expected)
                cursor
            },
            onSend = { batch, live ->
                sent.add(batch.number to live)
                MigrationBatchReceipt(null, null)
            },
        )
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { client })
        assertEquals(listOf(2L to true), sent)
        val synced = checkNotNull(stage.status())
        assertEquals(cursor, synced.activation?.cursor)
        assertFalse(synced.pending)
        assertFalse(CloudSync.needsBackgroundWork(synced))
        assertEquals(CloudSyncOutcome.IDLE, CloudSync.syncNow(history) { error("Client should not be used when caught up") })
    }

    @Test
    fun `CloudSync retries transient IO errors and finishes pending cancellation`() {
        val history = freshCloudJournal("retry-and-cancel")
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        assertTrue(history.saveNote(NoteEditor("note-1", "Note one", 1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")
        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        stage.recordActivation(checkpoint, "22222222-2222-4222-8222-222222222222")
        assertTrue(history.saveNote(NoteEditor("note-2", "Queued offline", 3_000L, "UTC", draft = false), done = true, atMillis = 4_000L))

        val failingClient = FakeCloudSyncClient(
            connection = connection,
            onSend = { _, _ -> throw IOException("temporary network drop") },
        )
        assertEquals(CloudSyncOutcome.RETRY, CloudSync.syncNow(history) { failingClient })
        assertTrue(checkNotNull(stage.status()).pending)

        val cancelHistory = freshCloudJournal("pending-cancel")
        val cancelStage = checkNotNull(cancelHistory.migrationStage)
        cancelHistory.startMigrationUpload(cancelHistory.textMigrationCheckpoint().preview().checkpointId, connection, "33333333-3333-4333-8333-333333333333")
        cancelStage.requestStop(MigrationStageStop.CANCEL_PENDING)
        assertTrue(CloudSync.needsBackgroundWork(cancelStage.status()))
        var cancelled = false
        val cancelClient = FakeCloudSyncClient(connection = connection, onCancel = { cancelled = true })
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(cancelHistory) { cancelClient })
        assertTrue(cancelled)
        assertEquals(MigrationStageStop.CANCELLED, cancelStage.status()?.stopping)
        assertFalse(CloudSync.needsBackgroundWork(cancelStage.status()))
    }

    @Test
    fun `device_removed persists removed state across reopen and stops background retries`() {
        val root = folder.newFolder("device-removed")
        val history = journalAt(root)
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        assertTrue(history.saveNote(NoteEditor("note-1", "Original", 1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")
        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        stage.recordActivation(checkpoint, "22222222-2222-4222-8222-222222222222")
        assertTrue(history.saveNote(NoteEditor("note-2", "After removal", 3_000L, "UTC", draft = false), done = true, atMillis = 4_000L))

        assertFalse(stage.recordDeviceRemovalIfRejected(MigrationStageRejected("stage_closed")))
        assertNull(stage.status()?.stopping)

        val removedClient = FakeCloudSyncClient(
            connection = connection,
            onSend = { _, _ -> throw MigrationStageRejected("device_removed") },
        )
        assertEquals(CloudSyncOutcome.FAILED, CloudSync.syncNow(history) { removedClient })
        assertEquals(MigrationStageStop.DEVICE_REMOVED, stage.status()?.stopping)
        assertFalse(CloudSync.needsBackgroundWork(stage.status()))
        history.close()

        val reopened = journalAt(root)
        val reopenedStatus = checkNotNull(reopened.migrationStage?.status())
        assertEquals(MigrationStageStop.DEVICE_REMOVED, reopenedStatus.stopping)
        assertFalse(CloudSync.needsBackgroundWork(reopenedStatus))
        assertEquals(CloudSyncOutcome.IDLE, CloudSync.syncNow(reopened) { error("Removed device must not keep syncing") })
        reopened.close()
    }

    @Test
    fun `restoring a trashed note after cloud deletion assigns a fresh ID and syncs without recovery`() {
        val history = freshCloudJournal("trash-restore-rekey")
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        val initial = NoteEditor("original-id", "First draft", 1_000L, "Europe/Zagreb", draft = false)
        assertTrue(history.saveNote(initial, done = true, atMillis = 2_000L))
        assertTrue(history.saveNote(
            initial.copy(text = "First draft updated", formatJson = """[["b",0,5]]"""),
            done = true, atMillis = 5_000L,
        ))
        val originalChanges = history.noteChanges("original-id")
        assertEquals(2, originalChanges.size)

        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")
        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        stage.recordActivation(checkpoint, "22222222-2222-4222-8222-222222222222")

        // Simulate D1 retired_notes semantics: deleting a note permanently retires its ID.
        val retiredIds = mutableSetOf<String>()
        val acceptedTexts = mutableMapOf<String, String>()
        val client = FakeCloudSyncClient(
            connection = connection,
            onSend = { batch, live ->
                assertTrue(live)
                val body = JSONObject(batch.body)
                val noteId = body.getString("noteId")
                if (body.isNull("part")) {
                    retiredIds.add(noteId)
                    acceptedTexts.remove(noteId)
                    MigrationBatchReceipt(null, null)
                } else if (noteId in retiredIds) {
                    MigrationBatchReceipt(deletedRevision = 1L, conflictRevision = null)
                } else {
                    acceptedTexts[noteId] = JSONObject(body.getString("part")).getString("text")
                    MigrationBatchReceipt(null, null)
                }
            },
        )

        val trashedAt = 10_000L
        history.moveToTrash("original-id", trashedAt)
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { client })
        assertTrue("original-id" in retiredIds)

        // Expired restore (> 24h) is ignored.
        assertTrue(history.restore(setOf("original-id"), trashedAt + VoiceHistory.TRASH_WINDOW_MILLIS).isEmpty())
        assertNotNull(history.getNote("original-id")?.trashedAtMillis)

        // Undo / Restore within 24h re-keys to a fresh non-retired ID with full metadata and history intact.
        val restoredIds = history.restore(setOf("original-id"), trashedAt + 5_000L)
        assertEquals(1, restoredIds.size)
        val restoredId = restoredIds.single()
        assertTrue(restoredId != "original-id")
        assertNull(history.getNote("original-id"))
        val restored = checkNotNull(history.getNote(restoredId))
        assertNull(restored.trashedAtMillis)
        assertEquals("First draft updated", restored.text)
        assertEquals(1_000L, restored.startedAtMillis)
        assertEquals(5_000L, restored.updatedAtMillis)
        assertEquals("Europe/Zagreb", restored.zoneId)
        assertEquals("""[["b",0,5]]""", restored.formatJson)
        assertEquals(originalChanges, history.noteChanges(restoredId))

        // Syncing the restored note and a later edit succeeds cleanly without landing in recovery.
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { client })
        assertEquals("First draft updated", acceptedTexts[restoredId])
        assertFalse(checkNotNull(stage.status()).hasRecoveredEdits)
        assertTrue(stage.recoveredEdits().isEmpty())

        assertTrue(history.saveNote(
            NoteEditor.from(restored).copy(text = "Edited after restore"),
            done = true, atMillis = 20_000L,
        ))
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { client })
        assertEquals("Edited after restore", acceptedTexts[restoredId])
        assertFalse(checkNotNull(stage.status()).hasRecoveredEdits)

        // Rollback local-vs-history verification remains consistent after Trash -> Restore -> Edit.
        val through = checkNotNull(stage.status()).batches
        stage.requestStop(MigrationStageStop.ROLLBACK_PENDING)
        val rollbackClient = FakeCloudSyncClient(
            connection = connection,
            onRollback = { MigrationRollbackReceipt(through, "44444444-4444-4444-8444-444444444444") },
        )
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { rollbackClient })
        assertEquals(MigrationStageStop.ROLLED_BACK, stage.status()?.stopping)
        history.close()
    }

    @Test
    fun `onMigrationOutboxChanged fires on save, trash, restore, and Drive restore without an Activity`() {
        var notifications = 0
        val history = journalAt(folder.newFolder("outbox-callback")) { notifications++ }
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        // No callback before cloud sync staging starts.
        assertTrue(history.saveNote(NoteEditor("pre-sync", "Local only", 1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
        assertEquals(0, notifications)

        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")

        // Draft writes do not commit to the outbox.
        assertTrue(history.saveNote(NoteEditor("draft-note", "Typing…", 3_000L, "UTC", draft = true), done = false, atMillis = 3_500L))
        assertEquals(0, notifications)

        // Saving a finished note commits to the outbox and fires the callback.
        assertTrue(history.saveNote(NoteEditor("saved-note", "Committed after stop", 4_000L, "UTC", draft = true), done = true, atMillis = 4_500L))
        assertEquals(1, notifications)

        // Trash and restore commit to the outbox and fire the callback.
        history.moveToTrash("saved-note", 5_000L)
        assertEquals(2, notifications)
        history.restore("saved-note", 6_000L)
        assertEquals(3, notifications)
        history.close()

        // Drive restore into an empty staged journal also fires the callback.
        var restoreNotifications = 0
        val emptyHistory = journalAt(folder.newFolder("restore-callback")) { restoreNotifications++ }
        emptyHistory.startMigrationUpload(emptyHistory.textMigrationCheckpoint().preview().checkpointId, connection, "22222222-2222-4222-8222-222222222222")
        emptyHistory.restoreFrom { stageDir ->
            val change = NoteChange.baseline("From Drive", 2_000L)
            val contentFile = File(stageDir, "restored-note.txt").apply { writeText("From Drive") }
            val historyFile = File(stageDir, "restored-note.edits.jsonl").apply {
                writeText(change.backupJson().toString() + "\n")
            }
            StagedJournal(listOf(StagedLog(
                BackupLog("restored-note", 1_000L, "UTC", text = "From Drive", updatedAtMillis = 2_000L,
                    changes = listOf(change)),
                note = StagedNote(contentFile, formattingFile = null, historyFile = historyFile),
            )))
        }
        assertEquals(1, restoreNotifications)
        emptyHistory.close()
    }

    @Test
    fun `permanent 4xx responses fail without retry while transient statuses retry`() {
        for ((status, reason) in listOf(
            400 to "invalid_batch",
            401 to "unauthorized",
            403 to "forbidden",
            404 to "not_found",
            409 to "stage_closed",
            413 to "batch_size",
        )) {
            val failure = migrationStageFailure(status, reason)
            assertTrue("Expected MigrationStageRejected for HTTP $status", failure is MigrationStageRejected)
            assertFalse("User-facing error must not say fixture: ${failure.message}",
                failure.message.orEmpty().contains("fixture", ignoreCase = true))
        }
        for (status in listOf(408, 429, 500, 502, 503)) {
            val failure = migrationStageFailure(status, null)
            assertFalse("Expected retryable IOException for HTTP $status", failure is MigrationStageRejected)
        }

        val history = freshCloudJournal("http-4xx-handling")
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))
        assertTrue(history.saveNote(NoteEditor("note-1", "Note one", 1_000L, "UTC", draft = false), done = true, atMillis = 2_000L))
        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")
        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        stage.recordActivation(checkpoint, "22222222-2222-4222-8222-222222222222")
        assertTrue(history.saveNote(NoteEditor("note-2", "Pending note", 3_000L, "UTC", draft = false), done = true, atMillis = 4_000L))

        val unauthorizedClient = FakeCloudSyncClient(connection = connection, onSend = { _, _ ->
            throw migrationStageFailure(401, "unauthorized")
        })
        assertEquals(CloudSyncOutcome.FAILED, CloudSync.syncNow(history) { unauthorizedClient })
        assertNull(stage.status()?.stopping)

        val notFoundClient = FakeCloudSyncClient(connection = connection, onSend = { _, _ ->
            throw migrationStageFailure(404, "not_found")
        })
        assertEquals(CloudSyncOutcome.FAILED, CloudSync.syncNow(history) { notFoundClient })

        val rateLimitedClient = FakeCloudSyncClient(connection = connection, onSend = { _, _ ->
            throw migrationStageFailure(429, null)
        })
        assertEquals(CloudSyncOutcome.RETRY, CloudSync.syncNow(history) { rateLimitedClient })

        val unavailableClient = FakeCloudSyncClient(connection = connection, onSend = { _, _ ->
            throw migrationStageFailure(503, null)
        })
        assertEquals(CloudSyncOutcome.RETRY, CloudSync.syncNow(history) { unavailableClient })
        history.close()
    }

    @Test
    fun `StagingRequestRejected surfaces friendly expired-approval message and keeps fallback errors`() {
        val expiredCode = parseStagingErrorCode(409, """{"error":"invalid_approval"}""")
        assertEquals("invalid_approval", expiredCode)
        assertEquals(
            "Sign-in approval expired (5-minute limit). Tap Cancel setup and Sign in as owner again.",
            StagingRequestRejected(409, expiredCode).message,
        )

        val enrolledCode = parseStagingErrorCode(409, """{"error":"enrollment_already_recorded"}""")
        assertEquals(
            "The stage was authorized. Continue with Start private upload to recover it.",
            StagingRequestRejected(409, enrolledCode).message,
        )

        val otherConflictCode = parseStagingErrorCode(409, """{"error":"request_unavailable"}""")
        assertEquals("request_unavailable", otherConflictCode)
        assertEquals(
            "The private staging service returned HTTP 409.",
            StagingRequestRejected(409, otherConflictCode).message,
        )

        assertNull(parseStagingErrorCode(409, "not-json"))
        assertNull(parseStagingErrorCode(409, """{"error":null}"""))
        assertNull(parseStagingErrorCode(500, """{"error":"invalid_approval"}"""))
        assertEquals(
            "The private staging service returned HTTP 500.",
            StagingRequestRejected(500, parseStagingErrorCode(500, """{"error":"invalid_approval"}""")).message,
        )
    }

    @Test
    fun `previewDisplayNotes sorts newest-first without altering canonical checkpoint order`() {
        val history = freshCloudJournal("preview-display-order")
        assertTrue(history.saveNote(NoteEditor("note-b", "Oldest note", 1_000L, "UTC", draft = false), done = true, atMillis = 1_000L))
        assertTrue(history.saveNote(NoteEditor("note-a", "Tied newer A", 2_000L, "UTC", draft = false), done = true, atMillis = 3_000L))
        assertTrue(history.saveNote(NoteEditor("note-c", "Tied newer C", 2_000L, "UTC", draft = false), done = true, atMillis = 3_000L))
        assertTrue(history.saveNote(NoteEditor("note-d", "Newest note", 4_000L, "UTC", draft = false), done = true, atMillis = 5_000L))

        val preview = history.textMigrationCheckpoint().preview()
        val canonicalIds = preview.notes.map { it.log.id }
        val canonicalCheckpointId = preview.checkpointId

        val displayNotes = previewDisplayNotes(preview)
        assertEquals(listOf("note-d", "note-c", "note-a", "note-b"), displayNotes.map { it.log.id })

        // Canonical preview list and checkpoint hash must remain unchanged.
        assertEquals(canonicalIds, preview.notes.map { it.log.id })
        assertEquals(canonicalCheckpointId, history.textMigrationCheckpoint().preview().checkpointId)

        val newestLog = displayNotes.first().log
        assertTrue(previewNoteTimestampLabel(newestLog, ZoneId.of("UTC")).startsWith("Edited "))
        assertTrue(
            previewNoteTimestampLabel(newestLog.copy(legacyUpdatedAt = true), ZoneId.of("UTC"))
                .startsWith("Last saved "),
        )
        history.close()
    }

    @Test
    fun `CloudSync pulls multi-page agent notes with provenance, deduplicates retries, and never echoes back`() {
        var outboxNotifications = 0
        val history = journalAt(folder.newFolder("pull-agent-notes")) { outboxNotifications++ }
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey))

        assertTrue(history.saveNote(NoteEditor("phone-1", "From phone", 1_000L, "UTC", draft = false), done = true, atMillis = 1_500L))
        history.startMigrationUpload(history.textMigrationCheckpoint().preview().checkpointId, connection, "11111111-1111-4111-8111-111111111111")
        stage.acknowledge(checkNotNull(stage.nextBatch()))
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        assertTrue(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        val startCursor = "22222222-2222-4222-8222-222222222222"
        val cursor1 = "33333333-3333-4333-8333-333333333333"
        val cursor2 = "44444444-4444-4444-8444-444444444444"
        stage.recordActivation(checkpoint, startCursor)
        outboxNotifications = 0

        val agentProvenance1 = SyncedNoteProvenance(
            connectionId = "conn-macbook",
            clientName = "OpenCode",
            label = "MacBook Air",
            createdAtMillis = 10_000L,
            sourceCreatedAtMillis = 10_000L,
            acceptedAtMillis = 10_500L,
            captureZone = "Europe/Zagreb",
        )
        val agentProvenance2 = SyncedNoteProvenance(
            connectionId = "conn-cli",
            clientName = "Antigravity CLI",
            label = null,
            createdAtMillis = 20_000L,
            sourceCreatedAtMillis = null,
            acceptedAtMillis = 20_000L,
            captureZone = "UTC",
        )

        val pulledCursors = mutableListOf<String?>()
        val client = FakeCloudSyncClient(
            connection = connection,
            onChanges = { after ->
                pulledCursors.add(after)
                when (after) {
                    startCursor -> SyncedChangesPage(
                        changes = listOf(
                            // Phone's own change echoed in /changes must be skipped.
                            SyncedChange("phone-1", 1L, "From phone", deleted = false, hasMigrationPayload = true, provenance = null),
                            SyncedChange("agent-note-1", 1L, "Created from MacBook Air", deleted = false, hasMigrationPayload = false, provenance = agentProvenance1),
                        ),
                        cursor = cursor1,
                        more = true,
                    )
                    cursor1 -> SyncedChangesPage(
                        changes = listOf(
                            // Duplicate of agent-note-1 must be ignored cleanly.
                            SyncedChange("agent-note-1", 1L, "Created from MacBook Air", deleted = false, hasMigrationPayload = false, provenance = agentProvenance1),
                            SyncedChange("agent-note-2", 1L, "Created from CLI", deleted = false, hasMigrationPayload = false, provenance = agentProvenance2),
                        ),
                        cursor = cursor2,
                        more = false,
                    )
                    else -> SyncedChangesPage(emptyList(), after, false)
                }
            },
        )

        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history, pullUpdates = true) { client })
        assertEquals(listOf<String?>(startCursor, cursor1), pulledCursors)
        assertEquals(cursor2, stage.status()?.activation?.cursor)
        assertFalse(checkNotNull(stage.status()).pending)
        assertEquals(0, outboxNotifications)

        val note1 = checkNotNull(history.getNote("agent-note-1"))
        assertEquals("Created from MacBook Air", note1.text)
        assertEquals(10_000L, note1.startedAtMillis)
        assertEquals(10_000L, note1.updatedAtMillis)
        assertEquals("Europe/Zagreb", note1.zoneId)
        assertEquals("MacBook Air", note1.createdByLabel)
        assertEquals("OpenCode", note1.createdByClient)
        assertEquals("conn-macbook", note1.createdByConnection)
        assertEquals(10_500L, note1.acceptedAtMillis)
        assertEquals(1L, note1.syncedRevision)
        assertEquals(1, history.noteChanges("agent-note-1").size)
        assertEquals("insert", history.noteChanges("agent-note-1").single().kind)
        assertEquals("Created from MacBook Air", history.noteChanges("agent-note-1").single().inserted)

        val note2 = checkNotNull(history.getNote("agent-note-2"))
        assertNull(note2.createdByLabel)
        assertEquals("Antigravity CLI", note2.createdByClient)
        assertEquals("Created by MacBook Air", noteAuthorBadge(note1.createdByLabel, note1.createdByClient))
        assertEquals("Created by Antigravity CLI", noteAuthorBadge(note2.createdByLabel, note2.createdByClient))
        assertNull(noteAuthorBadge(null, null))

        // Feed rows expose provenance and search matches the author label.
        runBlocking {
            val page = history.feed.page(bounds = null, trash = false, query = "MacBook Air", after = null)
            assertEquals(listOf("agent-note-1"), page.rows.map { it.id })
            assertEquals("MacBook Air", page.rows.single().createdByLabel)
            assertEquals("OpenCode", page.rows.single().createdByClient)
        }

        // Re-applying the same page is idempotent and does not enqueue outgoing batches.
        assertEquals(0, history.applyPulledChanges(cursor2, SyncedChangesPage(
            changes = listOf(
                SyncedChange("agent-note-1", 1L, "Created from MacBook Air", deleted = false, hasMigrationPayload = false, provenance = agentProvenance1),
            ),
            cursor = cursor2,
            more = false,
        )))
        assertFalse(checkNotNull(stage.status()).pending)

        // Rollback verification still succeeds when untouched agent-created notes exist locally.
        val through = checkNotNull(stage.status()).batches
        stage.requestStop(MigrationStageStop.ROLLBACK_PENDING)
        val rollbackClient = FakeCloudSyncClient(
            connection = connection,
            onRollback = { MigrationRollbackReceipt(through, cursor2) },
        )
        assertEquals(CloudSyncOutcome.SYNCED, CloudSync.syncNow(history) { rollbackClient })
        assertEquals(MigrationStageStop.ROLLED_BACK, stage.status()?.stopping)
        history.close()
    }

    @Test
    fun `upgrading an existing DB v3 journal to v4 preserves all notes and Drive restore stays compatible`() {
        val root = folder.newFolder("upgrade-v3-to-v4")
        val dbFile = File(root, "activity-logger.db")
        SQLiteDatabase.openOrCreateDatabase(dbFile, null).use { db ->
            db.execSQL("""
                CREATE TABLE voice_logs (
                    id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL, zone_id TEXT NOT NULL,
                    state TEXT NOT NULL, duration INTEGER, trashed_at INTEGER)
            """.trimIndent())
            db.execSQL("""
                CREATE TABLE text_logs (
                    id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL, zone_id TEXT NOT NULL,
                    trashed_at INTEGER, text TEXT NOT NULL, updated_at INTEGER NOT NULL, draft INTEGER NOT NULL,
                    format_json TEXT NOT NULL DEFAULT '', legacy_updated_at INTEGER NOT NULL DEFAULT 0)
            """.trimIndent())
            db.execSQL("""
                CREATE TABLE note_changes (
                    note_id TEXT NOT NULL REFERENCES text_logs(id) ON DELETE CASCADE,
                    sequence INTEGER NOT NULL, group_id INTEGER NOT NULL, at_ms INTEGER NOT NULL,
                    kind TEXT NOT NULL, offset INTEGER NOT NULL, removed TEXT NOT NULL,
                    inserted TEXT NOT NULL, gap_ms INTEGER, PRIMARY KEY (note_id, sequence))
            """.trimIndent())
            db.execSQL("INSERT INTO text_logs VALUES ('v3-note', 1000, 'UTC', NULL, 'Saved on v3', 2000, 0, '', 0)")
            db.execSQL("INSERT INTO note_changes VALUES ('v3-note', 1, 1, 2000, 'insert', 0, '', 'Saved on v3', 3000)")
            db.version = 3
        }

        val upgraded = journalAt(root)
        val note = checkNotNull(upgraded.getNote("v3-note"))
        assertEquals("Saved on v3", note.text)
        assertEquals(1000L, note.startedAtMillis)
        assertEquals(2000L, note.updatedAtMillis)
        assertNull(note.createdByLabel)
        assertNull(note.createdByClient)
        assertNull(note.createdByConnection)
        assertNull(note.acceptedAtMillis)
        assertNull(note.syncedRevision)
        assertEquals(1, upgraded.noteChanges("v3-note").size)
        upgraded.close()

        // Drive v2 backup restore into a fresh v4 database succeeds cleanly with null provenance.
        val restoredHistory = freshCloudJournal("v4-drive-restore")
        restoredHistory.restoreFrom { stageDir ->
            val change = NoteChange.baseline("Restored into v4", 5_000L)
            val contentFile = File(stageDir, "restored-v4.txt").apply { writeText("Restored into v4") }
            val historyFile = File(stageDir, "restored-v4.edits.jsonl").apply {
                writeText(change.backupJson().toString() + "\n")
            }
            StagedJournal(listOf(StagedLog(
                BackupLog("restored-v4", 4_000L, "UTC", text = "Restored into v4", updatedAtMillis = 5_000L,
                    changes = listOf(change)),
                note = StagedNote(contentFile, formattingFile = null, historyFile = historyFile),
            )))
        }
        val restored = checkNotNull(restoredHistory.getNote("restored-v4"))
        assertEquals("Restored into v4", restored.text)
        assertNull(restored.createdByLabel)
        assertNull(restored.createdByClient)
        restoredHistory.close()
    }

    private fun freshCloudJournal(name: String): VoiceHistory = journalAt(folder.newFolder(name))

    private fun journalAt(root: File, onOutboxChanged: ((VoiceHistory) -> Unit)? = null): VoiceHistory {
        val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
            override fun getFilesDir() = root
            override fun getDatabasePath(name: String) = File(root, name)
        }
        return VoiceHistory(context, enableCloudSync = true, onMigrationOutboxChanged = onOutboxChanged)
    }

    private class FakeCloudSyncClient(
        connection: CloudSyncConnection,
        private val onReconcileActivation: (MigrationStageCheckpoint, () -> Unit) -> String = { _, _ ->
            "22222222-2222-4222-8222-222222222222"
        },
        private val onSend: (MigrationStageBatch, Boolean) -> MigrationBatchReceipt = { _, _ ->
            MigrationBatchReceipt(null, null)
        },
        private val onCancel: () -> Unit = {},
        private val onRollback: () -> MigrationRollbackReceipt = {
            MigrationRollbackReceipt(0L, "33333333-3333-4333-8333-333333333333")
        },
        private val onReconcile: (MigrationStageBatch) -> MigrationBatchReceipt? = { null },
        private val onChanges: (String?) -> SyncedChangesPage = { after ->
            SyncedChangesPage(emptyList(), after, false)
        },
    ) : MigrationStageClient(connection, "11111111-1111-4111-8111-111111111111") {
        override fun reconcileActivation(checkpoint: MigrationStageCheckpoint, onCheckpointChanged: () -> Unit): String =
            onReconcileActivation(checkpoint, onCheckpointChanged)

        override fun send(batch: MigrationStageBatch, live: Boolean): MigrationBatchReceipt = onSend(batch, live)

        override fun changes(after: String?): SyncedChangesPage = onChanges(after)

        override fun cancel() = onCancel()

        override fun rollback(): MigrationRollbackReceipt = onRollback()

        override fun reconcile(batch: MigrationStageBatch): MigrationBatchReceipt? = onReconcile(batch)
    }
}
