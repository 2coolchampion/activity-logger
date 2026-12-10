package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class TextMigrationPreviewTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory(context)

    @Test
    fun `preview keeps exact saved text and history at the checkpoint while another connection saves`() {
        val first = NoteEditor("formatted", "🌱 e\u0301\n", 200L, "Pacific/Auckland", draft = false)
        history.saveFixtureNote(first, done = true, atMillis = 300L, burstGapMillis = 150L)
        val formatted = first.copy(text = "🌱 e\u0301\n雪", formatJson = "[[\"b\",0,2],[\"i\",3,5]]")
        history.saveFixtureNote(formatted, done = true, atMillis = 350L, burstGapMillis = 150L)
        val cleared = first.copy(id = "cleared", text = "Clear me")
        history.saveFixtureNote(cleared, done = true, atMillis = 301L)
        history.saveFixtureNote(cleared.copy(text = ""), done = true, atMillis = 351L)
        history.saveFixtureNote(first.copy(id = "draft", draft = true), done = false)
        history.saveFixtureNote(first.copy(id = "trashed"), done = true)
        history.moveToTrash("trashed", 400L)

        val checkpoint = history.textMigrationCheckpoint()
        val concurrent = VoiceHistory(context)
        val preview =
            checkpoint.preview { candidate ->
                concurrent.saveFixtureNote(
                    formatted.copy(text = "🌱 e\u0301\n雪!"),
                    done = true,
                    atMillis = 500L,
                )
                candidate
            }
        assertEquals(listOf("cleared", "formatted"), preview.notes.map { it.log.id })
        assertEquals("", preview.notes.first().log.text)
        assertEquals(
            TextLog(
                "formatted",
                200L,
                "Pacific/Auckland",
                null,
                "🌱 e\u0301\n雪",
                350L,
                false,
                "[[\"b\",0,2],[\"i\",3,5]]",
                false,
            ),
            preview.notes.last().log,
        )
        assertEquals(
            listOf(
                NoteChange(1, 1, 300L, "insert", 0, "", "🌱 e\u0301\n", 150L),
                NoteChange(2, 1, 350L, "insert", 6, "", "雪", 150L),
            ),
            preview.notes.last().changes,
        )
        val fresh = history.textMigrationCheckpoint().preview()
        assertEquals("🌱 e\u0301\n雪!", fresh.notes.last().log.text)
        assertNotEquals(preview.checkpointId, fresh.checkpointId)
        assertEquals(400L, history.getNote("trashed")!!.trashedAtMillis)
        assertEquals("draft", history.latestDraft()?.id)
    }

    @Test
    fun `verification rejects missing extra duplicate or changed notes without changing the source`() {
        val editor =
            NoteEditor("sample", "🌱", 200L, "UTC", draft = false, formatJson = "[[\"b\",0,2]]")
        history.saveFixtureNote(editor, done = true, atMillis = 300L)
        val checkpoint = history.textMigrationCheckpoint()
        val original = checkpoint.preview()

        for (mutate in
            listOf<(List<MigrationNote>) -> List<MigrationNote>>(
                { emptyList() },
                { it + it.single().copy(log = it.single().log.copy(id = "extra")) },
                { it + it },
                { it.map { note -> note.copy(log = note.log.copy(id = "substitute")) } },
                { it.map { note -> note.copy(log = note.log.copy(text = "🌿")) } },
                { it.map { note -> note.copy(log = note.log.copy(formatJson = "[[\"b\",0,1]]")) } },
                { it.map { note -> note.copy(log = note.log.copy(formatJson = "[[\"b\",0,3]]")) } },
                { it.map { note -> note.copy(log = note.log.copy(startedAtMillis = 201L)) } },
                { it.map { note -> note.copy(log = note.log.copy(updatedAtMillis = 301L)) } },
                { it.map { note -> note.copy(log = note.log.copy(zoneId = "Asia/Kathmandu")) } },
                { it.map { note -> note.copy(log = note.log.copy(legacyUpdatedAt = true)) } },
                {
                    it.map { note ->
                        note.copy(changes = note.changes.map { change -> change.copy(groupId = 2) })
                    }
                },
                {
                    it.map { note ->
                        note.copy(
                            changes = note.changes.map { change -> change.copy(gapMillis = 10L) }
                        )
                    }
                },
            )) {
            assertThrows(IllegalArgumentException::class.java) { checkpoint.preview(mutate) }
        }
        assertEquals(original, history.textMigrationCheckpoint().preview())
    }

    @Test
    fun `normal large replacements preserve history beyond a D1 row`() {
        val first =
            NoteEditor(
                "fixture-long-history",
                "A".repeat(448 * 1024),
                200L,
                "Europe/Zagreb",
                draft = false,
            )
        val versions =
            listOf(
                first,
                first.copy(text = "B".repeat(first.text.length)),
                first.copy(text = "C".repeat(first.text.length)),
                first.copy(text = "D".repeat(first.text.length)),
            )
        for ((index, editor) in versions.withIndex()) {
            assertTrue(
                history.saveFixtureNote(
                    editor,
                    done = true,
                    atMillis = 300L + 10_000 * index,
                    burstGapMillis = 3_000,
                )
            )
            if (index >= 2) {
                val note = history.textMigrationCheckpoint().preview().notes.single()
                assertEquals(editor.text, note.log.text)
                assertEquals(index + 1, note.changes.size)
                assertTrue(note.stageJson().toString().toByteArray().size > 2 * 1024 * 1024)
            }
        }
    }
}
