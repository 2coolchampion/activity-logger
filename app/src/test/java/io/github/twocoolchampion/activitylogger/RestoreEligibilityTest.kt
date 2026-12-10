package io.github.twocoolchampion.activitylogger

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class RestoreEligibilityTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory.get(context)

    @Test
    fun `backup restore review reflects current local eligibility`() {
        val generation = BackupGeneration("generation", 1_000L, 1)
        assertEquals(
            BackupRestoreReview.Confirm(generation),
            reviewBackupRestore(generation, history::restoreEligibility),
        )

        history.begin("failed-before-restore")
        assertFalse(history.finish("failed-before-restore", interrupted = false))
        val blocked =
            reviewBackupRestore(generation, history::restoreEligibility)
                as BackupRestoreReview.Blocked
        val recording = blocked.eligibility.failedRecordings.single()
        assertEquals("failed-before-restore", recording.id)
        assertFalse(recording.hasRetainedData)

        history.removeFailedRecording(recording)
        assertEquals(
            BackupRestoreReview.Confirm(generation),
            reviewBackupRestore(generation, history::restoreEligibility),
        )
    }

    @Test
    fun `a failed empty attempt blocks the download until explicitly removed`() {
        history.begin("empty")
        assertFalse(history.finish("empty", interrupted = false))
        assertTrue(history.journalSnapshot().isEmpty())

        var downloaded = false
        val blocked =
            assertThrows(RestoreBlockedException::class.java) {
                history.restoreFrom {
                    downloaded = true
                    error("Restore preparation should not run")
                }
            }
        assertFalse(downloaded)
        val entry = blocked.eligibility.failedRecordings.single()
        assertEquals("empty", entry.id)
        assertFalse(entry.hasRetainedData)

        history.removeFailedRecording(entry)
        history.restoreEligibility().requireEmpty()
    }

    @Test
    fun `confirming removal of an empty entry cannot delete audio found afterwards`() {
        val output = history.begin("late-segment")
        assertFalse(history.finish("late-segment", interrupted = false))
        val empty = history.restoreEligibility().failedRecordings.single()
        val sample = byteArrayOf(1, 2, 3)
        val segment = RecordingSegments(output).next().apply { writeBytes(sample) }

        assertThrows(IllegalStateException::class.java) { history.removeFailedRecording(empty) }
        assertArrayEquals(sample, segment.readBytes())

        val retained = history.restoreEligibility().failedRecordings.single()
        assertTrue(retained.hasRetainedData)
        history.removeFailedRecording(retained)
        assertFalse(segment.exists())
        history.restoreEligibility().requireEmpty()
    }

    @Test
    fun `active notes trash pending recordings and unrecognized files are distinct blockers`() {
        val active = NoteEditor.new().copy(text = "Current")
        val trashed = NoteEditor.new().copy(text = "In Trash")
        history.saveFixtureNote(active, done = true)
        history.saveFixtureNote(trashed, done = true)
        history.moveToTrash(trashed.id, 1_800_000_000_000L)
        val pending = history.begin("pending")
        val orphan =
            File(requireNotNull(pending.parentFile), "unrecognized.m4a").apply {
                writeBytes(byteArrayOf(4))
            }

        val gate = history.restoreEligibility()
        assertEquals(1, gate.activeLogs)
        assertEquals(1, gate.trashedLogs)
        assertEquals(1, gate.pendingRecordings)
        assertTrue(gate.unrecognizedFiles)
        assertTrue(gate.failedRecordings.isEmpty())
        assertThrows(RestoreBlockedException::class.java) { gate.requireEmpty() }
        assertTrue(orphan.isFile)
    }

    @Test
    fun `streamed status matches persisted fingerprints and reports later edits`() {
        val active = NoteEditor.new().copy(text = "a")
        val trashed = NoteEditor.new().copy(text = "In Trash")
        history.saveFixtureNote(active, done = false, atMillis = 20)
        history.saveFixtureNote(
            active.copy(text = "ab", formatJson = """[["b",0,1]]"""),
            done = true,
            atMillis = 30,
        )
        history.saveFixtureNote(trashed, done = true, atMillis = 40)
        history.moveToTrash(trashed.id, 1_800_000_000_000L)
        val state = DriveBackupState(context)
        state.complete(
            BackupCommit("generation", 50),
            DriveBackupState.fingerprints(history.backupEntries()),
        )

        assertEquals(0, state.journalStatus(history).pendingCount)
        history.saveFixtureNote(active.copy(text = "ac"), done = true, atMillis = 60)
        assertEquals(1, state.journalStatus(history).pendingCount)
    }
}
