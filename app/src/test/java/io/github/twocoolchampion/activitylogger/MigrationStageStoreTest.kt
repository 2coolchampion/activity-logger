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

    @Test
    fun `a long Unicode history spans batches and preserves the pending body after reopen`() {
        val path = folder.newFile("staging.db")
        val text = "x" + "🌱".repeat(16_490)
        val note = MigrationNote(TextLog("long-note", 1, "UTC", null, text, 2, false, legacyUpdatedAt = true),
            listOf(NoteChange.baseline(text, 2)))
        val payload = note.stageJson().toString()
        val partLimit = 16 * 1024
        assertTrue(payload[partLimit - 1].isHighSurrogate())
        assertTrue(payload[partLimit].isLowSurrogate())
        val connection = checkNotNull(FixtureConnection.parse("https://127.0.0.1:8787", "a".repeat(64)))
        val pending = SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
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
        val connection = checkNotNull(FixtureConnection.parse("https://127.0.0.1:8787", "a".repeat(64)))
        val note = MigrationFixture.formatted
        val later = note.copy(log = note.log.copy(text = "Saved after the checkpoint"))
        val earlier = SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            stage.initialize(db)
            db.stageTransaction { stage.start(db, connection, listOf(note)) }
            stage.acknowledge(checkNotNull(stage.nextBatch()))
            checkNotNull(db.stageTransaction { stage.checkpoint(db) { listOf(note) } }).also {
                assertTrue(stage.recordVerification(it))
                db.stageTransaction { stage.record(db, note.log.id, later) }
                assertThrows(IllegalStateException::class.java) { stage.confirmActivation(it) }
                assertNull(stage.status()?.activation)
            }.also {
                // Leave the previous staging schema and populated outbox on disk for the upgrade.
                db.execSQL("DROP TABLE migration_stage_activation")
                db.execSQL("DROP TABLE migration_stage_recovery")
            }
        }
        val confirmed = SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            stage.initialize(db)
            stage.acknowledge(checkNotNull(stage.nextBatch()))
            val mostRecent = checkNotNull(db.stageTransaction { stage.checkpoint(db) { listOf(later) } })
            assertTrue(stage.recordVerification(mostRecent))
            assertTrue(earlier != mostRecent)
            stage.confirmActivation(mostRecent)
            db.stageTransaction { stage.record(db, note.log.id, note) }
            mostRecent
        }
        val cursor = "41f4b51d-0fa5-41a5-99d7-d2016a6901b7"
        val pending = SQLiteDatabase.openOrCreateDatabase(path, null).use { db ->
            val stage = MigrationStageStore { db }
            assertEquals(MigrationActivation(confirmed, cursor = null), stage.status()?.activation)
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
}
