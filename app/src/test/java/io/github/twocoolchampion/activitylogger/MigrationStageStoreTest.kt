package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class MigrationStageStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private fun sampleNote(): MigrationNote {
        val text = "Checked formatting and history."
        val log =
            TextLog(
                id = "sample-note-1",
                startedAtMillis = 1_700_000_000_000L,
                zoneId = "Europe/Zagreb",
                trashedAtMillis = null,
                text = text,
                updatedAtMillis = 1_700_000_001_000L,
                draft = false,
                formatJson = """[["b",0,7]]""",
                legacyUpdatedAt = false,
            )
        return MigrationNote(
            log,
            listOf(NoteChange(1, 1, 1_700_000_001_000L, "insert", 0, "", text, 3_000L)),
        )
    }

    @Test
    fun `device removal keeps the pending request without inventing a stage on an unconnected journal`() {
        val path = folder.newFile("device-removal.db")
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        val pending =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                assertFalse(stage.recordDeviceRemoval())
                assertNull(stage.status())
                db.stageTransaction { stage.start(db, connection, listOf(sampleNote())) }
                checkNotNull(stage.nextBatch()).also { assertTrue(stage.recordDeviceRemoval()) }
            }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationStageStop.DEVICE_REMOVED, stage.status()?.stopping)
            assertEquals(pending, stage.pendingBatch())
            assertNull(stage.nextBatch())
            assertFalse(stage.active(db))
        }
    }

    @Test
    fun `a long Unicode history spans batches and preserves the pending body after reopen`() {
        val path = folder.newFile("staging.db")
        val text = "x" + "🌱".repeat(16_490)
        val note =
            MigrationNote(
                TextLog("long-note", 1, "UTC", null, text, 2, false, legacyUpdatedAt = true),
                listOf(NoteChange.baseline(text, 2)),
            )
        val payload = note.stageJson().toString()
        val partLimit = 16 * 1024
        assertTrue(payload[partLimit - 1].isHighSurrogate())
        assertTrue(payload[partLimit].isLowSurrogate())
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        val pending =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                db.stageTransaction { stage.start(db, connection, listOf(note)) }
                assertTrue(stage.status()?.pending == true)
                checkNotNull(stage.nextBatch())
            }
        assertEquals(partLimit - 1, JSONObject(pending.body).getString("part").length)
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(pending, stage.nextBatch())
            val reassembled = StringBuilder()
            var sent = 0L
            while (true) {
                val batch = stage.nextBatch() ?: break
                val wire = JSONObject(batch.body)
                val part = wire.getString("part")
                assertFalse(part.first().isLowSurrogate())
                assertFalse(part.last().isHighSurrogate())
                assertEquals(reassembled.length, wire.getInt("offset"))
                reassembled.append(part)
                stage.acknowledge(batch)
                sent++
            }
            assertTrue(sent > 1)
            assertEquals(payload, reassembled.toString())
            val checkpoint = db.stageTransaction { stage.checkpoint(db) { listOf(note) } }
            assertNotNull(checkpoint)
            assertEquals(sent, checkpoint?.through)
            assertEquals(1L, checkpoint?.sequence)
            assertFalse(checkNotNull(stage.status()).pending)
        }
    }

    @Test
    fun `activation freezes the verified checkpoint and preserves a rejected later save on reopen`() {
        val path = folder.newFile("activation.db")
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        val note = sampleNote()
        val later = note.copy(log = note.log.copy(text = "Saved after the checkpoint"))
        val earlier =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                db.stageTransaction { stage.start(db, connection, listOf(note)) }
                stage.acknowledge(checkNotNull(stage.nextBatch()))
                checkNotNull(db.stageTransaction { stage.checkpoint(db) { listOf(note) } })
                    .also {
                        assertTrue(stage.recordVerification(it))
                        db.stageTransaction { stage.record(db, note.log.id, later) }
                        assertThrows(IllegalStateException::class.java) {
                            stage.confirmActivation(it)
                        }
                        assertNull(stage.status()?.activation)
                    }
                    .also {
                        // Leave the previous staging schema and populated outbox on disk for the
                        // upgrade.
                        db.execSQL("DROP TABLE migration_stage_activation")
                        db.execSQL("DROP TABLE migration_stage_recovery")
                    }
            }
        val confirmed =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                stage.acknowledge(checkNotNull(stage.nextBatch()))
                val mostRecent =
                    checkNotNull(db.stageTransaction { stage.checkpoint(db) { listOf(later) } })
                assertTrue(stage.recordVerification(mostRecent))
                assertTrue(earlier != mostRecent)
                stage.confirmActivation(mostRecent)
                db.stageTransaction { stage.record(db, note.log.id, note) }
                mostRecent
            }
        val cursor = "41f4b51d-0fa5-41a5-99d7-d2016a6901b7"
        val pending =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                assertEquals(
                    MigrationActivation(confirmed, cursor = null),
                    stage.status()?.activation,
                )
                assertTrue(checkNotNull(stage.status()).pending)
                stage.recordActivation(confirmed, cursor)
                checkNotNull(stage.nextBatch())
            }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationActivation(confirmed, cursor), stage.status()?.activation)
            assertEquals(pending, stage.nextBatch())
            stage.acknowledge(pending, deletedRevision = 1)
            assertFalse(checkNotNull(stage.status()).pending)
        }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertTrue(checkNotNull(stage.status()).hasRecoveredEdits)
            assertEquals(listOf(note.log.text), stage.recoveredEdits())
        }
    }

    @Test
    fun `pause preserves the same batch and cancellation stays pending across reopening`() {
        val path = folder.newFile("cancel.db")
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        val note = sampleNote()
        val batch =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                db.stageTransaction { stage.start(db, connection, listOf(note)) }
                val first = checkNotNull(stage.nextBatch())
                stage.pause()
                db.stageTransaction { stage.record(db, note.log.id, null) }
                assertNull(stage.nextBatch())
                first
            }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationStageStop.PAUSED, stage.status()?.stopping)
            stage.resumeStaging()
            assertEquals(batch, stage.nextBatch())
            stage.acknowledge(batch)
            stage.requestStop(MigrationStageStop.CANCEL_PENDING)
            assertNull(stage.nextBatch())
        }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationStageStop.CANCEL_PENDING, stage.status()?.stopping)
            stage.completeCancellation()
            assertEquals(MigrationStageStop.CANCELLED, stage.status()?.stopping)
            assertFalse(stage.active(db))
            db.stageTransaction { stage.start(db, connection, listOf(note)) }
            assertNull(stage.status()?.stopping)
            assertEquals(1L, stage.nextBatch()?.number)
        }
    }

    @Test
    fun `rollback verifies saved notes before going local and keeps unsettled and recovered edits`() {
        val path = folder.newFile("rollback.db")
        val connection = checkNotNull(CloudSyncConnection.parse(PRODUCTION_ORIGIN, "a".repeat(64)))
        val note = sampleNote()
        val later = note.copy(log = note.log.copy(id = "local-later"))
        val queued = note.copy(log = note.log.copy(id = "local-outstanding"))
        val activationCursor = "41f4b51d-0fa5-41a5-99d7-d2016a6901b7"
        val conflicted = note.copy(log = note.log.copy(text = "Old phone text kept for recovery"))
        val receipt = MigrationRollbackReceipt(5, "741a858e-92c9-4f68-b6f9-702d820b20a7")
        val pending =
            SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
                val stage = MigrationStageStore { db }
                stage.initialize(db)
                db.stageTransaction { stage.start(db, connection, listOf(note)) }
                stage.acknowledge(checkNotNull(stage.nextBatch()))
                val checkpoint =
                    checkNotNull(db.stageTransaction { stage.checkpoint(db) { listOf(note) } })
                check(stage.recordVerification(checkpoint))
                stage.confirmActivation(checkpoint)
                stage.recordActivation(checkpoint, activationCursor)
                db.stageTransaction { stage.record(db, note.log.id, null) }
                stage.acknowledge(checkNotNull(stage.nextBatch()))
                db.stageTransaction { stage.record(db, note.log.id, note) }
                stage.acknowledge(checkNotNull(stage.nextBatch()), deletedRevision = 2)
                db.stageTransaction { stage.record(db, note.log.id, conflicted) }
                stage.acknowledge(checkNotNull(stage.nextBatch()), conflictRevision = 3)
                db.stageTransaction { stage.record(db, later.log.id, later) }
                checkNotNull(stage.nextBatch()).also {
                    stage.requestStop(MigrationStageStop.ROLLBACK_PENDING)
                }
            }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationStageStop.ROLLBACK_PENDING, stage.status()?.stopping)
            assertEquals(pending, stage.pendingBatch())
            assertNull(stage.nextBatch())
            stage.acknowledge(pending)
            db.stageTransaction { stage.record(db, queued.log.id, queued) }
            assertThrows(IllegalStateException::class.java) {
                db.stageTransaction {
                    stage.completeRollback(db, receipt, listOf(conflicted, later))
                }
            }
            assertEquals(MigrationStageStop.ROLLBACK_PENDING, stage.status()?.stopping)
            db.stageTransaction {
                stage.completeRollback(db, receipt, listOf(conflicted, later, queued))
            }
        }
        SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationStageStop.ROLLED_BACK, stage.status()?.stopping)
            assertTrue(checkNotNull(stage.status()).pending)
            assertFalse(stage.active(db))
            assertEquals(listOf(conflicted.log.text, note.log.text), stage.recoveredEdits())
        }
    }
}
