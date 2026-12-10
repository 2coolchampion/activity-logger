package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.time.ZoneId
import java.util.concurrent.CancellationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CloudSyncPolicyTest {
    private val validKey = "a".repeat(64)
    private val checkpoint = MigrationStageCheckpoint(1L, 1L, "manifest")
    private val triggers = listOf(CloudSyncTrigger.MANUAL, CloudSyncTrigger.SCHEDULED)

    @Test
    fun `stagingConnection accepts only the production HTTPS origin`() {
        val production = stagingConnection(PRODUCTION_ORIGIN, validKey)
        assertNotNull(production)
        assertEquals(PRODUCTION_ORIGIN, production?.origin)

        val normalized = stagingConnection("$PRODUCTION_ORIGIN:443/", validKey)
        assertEquals(PRODUCTION_ORIGIN, normalized?.origin)

        assertNull(
            stagingConnection(
                "http://activity-logger-agent-access.franvidicek.workers.dev",
                validKey,
            )
        )
        assertNull(stagingConnection("$PRODUCTION_ORIGIN:8443", validKey))
        assertNull(stagingConnection("https://other.workers.dev", validKey))
        assertNull(stagingConnection(PRODUCTION_ORIGIN, "not-a-hex-key"))
        assertNull(stagingConnection("https://127.0.0.1:8787", validKey))
        assertNull(stagingConnection("http://127.0.0.1:8787", validKey))
    }

    @Test
    fun `permanent 4xx responses fail without retry while transient statuses retry`() {
        for ((status, reason) in
            listOf(
                400 to "invalid_batch",
                401 to "unauthorized",
                403 to "forbidden",
                404 to "not_found",
                409 to "stage_closed",
                413 to "batch_size",
            )) {
            val failure = migrationStageFailure(status, reason)
            assertTrue(
                "Expected MigrationStageRejected for HTTP $status",
                failure is MigrationStageRejected,
            )
            assertFalse(
                "User-facing error must not say fixture: ${failure.message}",
                failure.message.orEmpty().contains("fixture", ignoreCase = true),
            )
        }
        for (status in listOf(408, 429, 500, 502, 503)) {
            val failure = migrationStageFailure(status, null)
            assertFalse(
                "Expected retryable IOException for HTTP $status",
                failure is MigrationStageRejected,
            )
        }
    }

    @Test
    fun `activation precedes drain and pull while pending stops take priority`() {
        for (trigger in triggers) {
            val calls = mutableListOf<String>()
            fun run(status: MigrationStageStatus) =
                runCloudSync(
                    trigger,
                    status,
                    shouldContinue = { true },
                    finish = { calls += it.name },
                    activate = { calls += it.manifest },
                    drain = { calls += "drain" },
                    pull = { calls += "pull" },
                    recordRemoval = { error("No removal expected") },
                )
            assertEquals(CloudSyncOutcome.Completed, run(status(cursor = null)))
            assertEquals(listOf("manifest", "drain", "pull"), calls)
            for (stop in
                listOf(MigrationStageStop.CANCEL_PENDING, MigrationStageStop.ROLLBACK_PENDING)) {
                calls.clear()
                assertEquals(CloudSyncOutcome.Completed, run(status(stop = stop)))
                assertEquals(listOf(stop.name), calls)
            }
            calls.clear()
            assertEquals(
                CloudSyncOutcome.Idle,
                run(status(stop = MigrationStageStop.DEVICE_REMOVED)),
            )
            assertTrue(calls.isEmpty())
        }
    }

    @Test
    fun `setup reconciles activation without transferring live changes`() {
        var confirmed: MigrationStageCheckpoint? = null
        for (cursor in listOf(null, "active")) {
            val outcome =
                runCloudSync(
                    CloudSyncTrigger.SETUP,
                    status(cursor),
                    shouldContinue = { true },
                    finish = { error("Nothing to stop") },
                    activate = { confirmed = it },
                    drain = { error("Setup must leave live transfer to sync") },
                    pull = { error("Setup must leave live transfer to sync") },
                    recordRemoval = { error("No removal expected") },
                )
            assertEquals(
                if (cursor == null) CloudSyncOutcome.Completed else CloudSyncOutcome.Idle,
                outcome,
            )
        }
        assertEquals(checkpoint, confirmed)
    }

    @Test
    fun `failures classify equally for manual and scheduled triggers`() {
        for (trigger in triggers) {
            var removals = 0
            fun run(failure: Exception) =
                runCloudSync(
                    trigger,
                    status(),
                    shouldContinue = { true },
                    finish = { error("Nothing to stop") },
                    activate = { error("Already active") },
                    drain = { throw failure },
                    pull = { error("Transfer failed") },
                    recordRemoval = {
                        removals++
                        true
                    },
                )
            assertEquals(CloudSyncOutcome.Retry(CloudSyncStep.TRANSFER), run(IOException()))
            val rejection = MigrationStageRejected("unauthorized")
            assertEquals(CloudSyncOutcome.Failed(rejection), run(rejection))
            assertEquals(
                CloudSyncOutcome.DeviceRemoved,
                run(MigrationStageRejected("device_removed")),
            )
            assertEquals(1, removals)
            val cancelled = CancellationException()
            assertSame(
                cancelled,
                assertThrows(CancellationException::class.java) { run(cancelled) },
            )
        }
    }

    @Test
    fun `cancellation interrupts transfer between durable steps`() {
        for (trigger in triggers) {
            var running = true
            val outcome =
                runCloudSync(
                    trigger,
                    status(),
                    shouldContinue = { running },
                    finish = { error("Nothing to stop") },
                    activate = { error("Already active") },
                    drain = { running = false },
                    pull = { error("Transfer interrupted") },
                    recordRemoval = { error("No removal expected") },
                )
            assertEquals(CloudSyncOutcome.Interrupted, outcome)
        }
    }

    @Test
    fun `pull applies each page before requesting the next and terminates on malformed cursors`() {
        for (terminal in listOf(null, "second")) {
            var cursor = "first"
            val calls = mutableListOf<String>()
            pullCloudPages(
                shouldContinue = { calls.size < 5 },
                readCursor = { cursor },
                readPage = {
                    calls += "read $it"
                    SyncedChangesPage(
                        emptyList(),
                        if (it == "first") "second" else terminal,
                        more = true,
                    )
                },
                applyPage = { after, page ->
                    calls += "apply $after"
                    cursor = page.cursor ?: cursor
                },
            )
            assertEquals(listOf("read first", "apply first", "read second", "apply second"), calls)
            assertEquals("second", cursor)
        }
    }

    @Test
    fun `preview display order leaves the canonical checkpoint order intact`() {
        fun note(id: String, time: Long) =
            MigrationNote(TextLog(id, time, "UTC", null, id, time, false), emptyList())
        val notes =
            listOf(
                note("note-a", 3_000),
                note("note-b", 1_000),
                note("note-c", 3_000),
                note("note-d", 5_000),
            )
        val preview = TextMigrationPreview("checkpoint", notes)
        assertEquals(
            listOf("note-d", "note-c", "note-a", "note-b"),
            previewDisplayNotes(preview).map { it.log.id },
        )
        assertEquals(
            listOf("note-a", "note-b", "note-c", "note-d"),
            preview.notes.map { it.log.id },
        )
        assertEquals("checkpoint", preview.checkpointId)

        val newest = notes.last().log
        assertTrue(previewNoteTimestampLabel(newest, ZoneId.of("UTC")).startsWith("Edited "))
        assertTrue(
            previewNoteTimestampLabel(newest.copy(legacyUpdatedAt = true), ZoneId.of("UTC"))
                .startsWith("Last saved ")
        )
    }

    private fun status(cursor: String? = "active", stop: MigrationStageStop? = null) =
        MigrationStageStatus(1, true, null, MigrationActivation(checkpoint, cursor), false, stop)
}
