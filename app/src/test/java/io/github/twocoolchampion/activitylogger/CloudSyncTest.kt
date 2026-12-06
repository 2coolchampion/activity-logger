package io.github.twocoolchampion.activitylogger

import android.content.ContextWrapper
import java.io.File
import java.io.IOException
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
    fun `stagingConnection accepts production origin and gates loopback on rehearsal mode`() {
        val production = stagingConnection(PRODUCTION_ORIGIN, validKey, allowRehearsalLoopback = false)
        assertNotNull(production)
        assertEquals(PRODUCTION_ORIGIN, production?.origin)

        val normalized = stagingConnection("$PRODUCTION_ORIGIN:443/", validKey, allowRehearsalLoopback = false)
        assertEquals(PRODUCTION_ORIGIN, normalized?.origin)

        assertNull(stagingConnection("http://activity-logger-agent-access.franvidicek.workers.dev", validKey, allowRehearsalLoopback = false))
        assertNull(stagingConnection("$PRODUCTION_ORIGIN:8443", validKey, allowRehearsalLoopback = false))
        assertNull(stagingConnection("https://other.workers.dev", validKey, allowRehearsalLoopback = false))
        assertNull(stagingConnection(PRODUCTION_ORIGIN, "not-a-hex-key", allowRehearsalLoopback = false))

        assertNull(stagingConnection("https://127.0.0.1:8787", validKey, allowRehearsalLoopback = false))
        val loopback = stagingConnection("https://127.0.0.1:8787", validKey, allowRehearsalLoopback = true)
        assertNotNull(loopback)
        assertEquals("https://127.0.0.1:8787", loopback?.origin)
        assertNull(stagingConnection("https://127.0.0.1", validKey, allowRehearsalLoopback = true))
        assertNull(stagingConnection("http://127.0.0.1:8787", validKey, allowRehearsalLoopback = true))
    }

    @Test
    fun `CloudSync stays idle before activation and syncs live batches after activation`() {
        val history = freshCloudJournal("live-sync")
        val stage = checkNotNull(history.migrationStage)
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey, allowRehearsalLoopback = false))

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
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey, allowRehearsalLoopback = false))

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
        val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, validKey, allowRehearsalLoopback = false))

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

    private fun freshCloudJournal(name: String): VoiceHistory = journalAt(folder.newFolder(name))

    private fun journalAt(root: File): VoiceHistory {
        val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
            override fun getFilesDir() = root
            override fun getDatabasePath(name: String) = File(root, name)
        }
        return VoiceHistory(context, enableCloudSync = true)
    }

    private class FakeCloudSyncClient(
        connection: FixtureConnection,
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
    ) : MigrationStageClient(connection, "11111111-1111-4111-8111-111111111111", releaseRehearsal = true) {
        override fun reconcileActivation(checkpoint: MigrationStageCheckpoint, onCheckpointChanged: () -> Unit): String =
            onReconcileActivation(checkpoint, onCheckpointChanged)

        override fun send(batch: MigrationStageBatch, live: Boolean): MigrationBatchReceipt = onSend(batch, live)

        override fun cancel() = onCancel()

        override fun rollback(): MigrationRollbackReceipt = onRollback()

        override fun reconcile(batch: MigrationStageBatch): MigrationBatchReceipt? = onReconcile(batch)
    }
}
