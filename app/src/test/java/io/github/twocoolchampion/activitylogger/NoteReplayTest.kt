package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class NoteReplayTest {
    @Test
    fun seeksThroughRepeatedLetterDeletionAndBackAcrossEmoji() {
        val original = "a👋aaba"
        val afterDeletion = "a👋aba"
        val deletion = TextDelta.between(original, afterDeletion, offsetHint = 4, removedCount = 1)
        val replay =
            NoteReplay(
                listOf(
                    NoteChange.baseline(original, 1_000),
                    NoteChange(
                        2,
                        2,
                        1_200,
                        deletion.kind,
                        deletion.offset,
                        deletion.removed,
                        deletion.inserted,
                        3_000,
                    ),
                    NoteChange(3, 3, 5_000, "replace", 1, "👋", "🌊", 3_000),
                )
            )

        assertEquals(original, replay.seek(0).text)
        val deleted = replay.seek(200)
        assertEquals(afterDeletion, deleted.text)
        assertEquals(4, deleted.change?.offset)
        assertEquals("a", deleted.change?.removed)
        assertEquals(1_400L, replay.durationMillis)
        assertEquals("a🌊aba", replay.seek(replay.durationMillis).text)
        assertEquals(afterDeletion, replay.seek(200).text)
        assertEquals(original, replay.seek(0).text)
    }

    @Test
    fun preservesCaptureOrderAcrossEqualAndBackwardsTimestamps() {
        val replay =
            NoteReplay(
                listOf(
                    NoteChange(1, 1, 1_000, "insert", 0, "", "a", 3_000),
                    NoteChange(2, 1, 1_000, "insert", 1, "", "b", 3_000),
                    NoteChange(3, 3, 900, "delete", 0, "a", "", 3_000),
                )
            )

        assertNull(replay.seek(0).change)
        assertEquals("a", replay.seek(300).text)
        assertEquals("ab", replay.seek(355).text)
        assertEquals("b", replay.seek(410).text)
        assertEquals(900L, replay.seek(410).change?.atMillis)
    }

    @Test
    fun rejectsAnOffsetWhereTheRecordedTextDoesNotMatch() {
        val replay =
            NoteReplay(
                listOf(
                    NoteChange.baseline("aba", 100),
                    NoteChange(2, 2, 200, "delete", 1, "a", "", 3_000),
                )
            )
        assertThrows(IllegalArgumentException::class.java) { replay.seek(100) }
    }
}
