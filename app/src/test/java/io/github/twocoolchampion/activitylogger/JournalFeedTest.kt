package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class JournalFeedTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory.get(context)
    private val feed
        get() = history.feed

    private fun seed(block: SQLiteDatabase.() -> Unit) {
        history.open()
        SQLiteDatabase.openDatabase(
                context.getDatabasePath("activity-logger.db").path,
                null,
                SQLiteDatabase.OPEN_READWRITE,
            )
            .use { db ->
                db.beginTransaction()
                try {
                    block(db)
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
    }

    private fun SQLiteDatabase.note(id: String, started: Long, edited: Long, body: String) {
        execSQL(
            "INSERT INTO text_logs(id,started_at,zone_id,text,updated_at,draft) VALUES(?,?,'UTC',?,?,0)",
            arrayOf(id, started, body, edited),
        )
    }

    private fun SQLiteDatabase.voice(id: String, at: Long, state: String = "saved") {
        execSQL(
            "INSERT INTO voice_logs(id,started_at,zone_id,state,duration) VALUES(?,?,'UTC',?,1200)",
            arrayOf(id, at, state),
        )
    }

    @Test
    fun `keyset paging merges voices and edits across ties without repeating or skipping rows`() =
        runBlocking {
            val ids = List(95) { "log-%03d".format(it) }
            seed {
                for ((index, id) in ids.withIndex()) {
                    if (index % 2 == 0) note(id, 100, 500, "Hello") else voice(id, 500)
                }
                voice("pending", 800, "pending")
                note("trashed", 100, 700, "Removed")
                execSQL("UPDATE text_logs SET trashed_at = 999 WHERE id = 'trashed'")
            }
            val rows = mutableListOf<FeedRow>()
            var next: FeedPosition? = null
            do {
                val page = feed.page(null, false, "", next)
                assertTrue(page.rows.size <= 40)
                rows.addAll(page.rows)
                next = page.next
            } while (next != null)
            assertEquals(ids.reversed(), rows.map { it.id })
            assertEquals(listOf("trashed"), feed.page(null, true, "", null).rows.map { it.id })
            assertEquals(setOf("trashed"), feed.trashIds())
            assertNull(feed.voice("pending"))
            assertEquals(1200L, feed.voice(ids[1])!!.durationMillis)
        }

    @Test
    fun `calendar filters respect local spring DST day and note edits`() = runBlocking {
        val day = LocalDate.of(2026, 3, 29)
        val zone = ZoneId.of("Europe/Zagreb")
        val today = FeedRange.TODAY.bounds(day, zone)!!
        val twoDays = FeedRange.TWO_DAYS.bounds(day, zone)!!
        assertEquals(23L * 3600 * 1000, today.last + 1 - today.first)
        assertEquals(47L * 3600 * 1000, twoDays.last + 1 - twoDays.first)
        seed {
            note("edited-today", twoDays.first - 1, today.first, "Resumed")
            voice("end-of-today", today.last)
            voice("yesterday", today.first - 1)
            voice("tomorrow", today.last + 1)
            voice("earlier", twoDays.first - 1)
        }
        assertEquals(
            listOf("end-of-today", "edited-today"),
            feed.page(today, false, "", null).rows.map { it.id },
        )
        assertEquals(
            listOf("end-of-today", "edited-today", "yesterday"),
            feed.page(twoDays, false, "", null).rows.map { it.id },
        )
    }

    @Test
    fun `global search matches beyond the preview across multiple pages alongside dates`() =
        runBlocking {
            assertTrue(feed.isEmpty())
            val start = Instant.parse("2020-06-28T13:00:00Z").toEpochMilli()
            seed {
                note("old", start, start + 1000, "а".repeat(1500) + " ŽIVOT")
                repeat(81) { note("other-$it", start, start + 12_000, "Different") }
                execSQL("UPDATE text_logs SET legacy_updated_at = 1 WHERE id = 'old'")
            }
            assertFalse(feed.isEmpty())
            val match = feed.page(null, false, "2020-06-28  život  NoTe", null)
            assertEquals("old", match.rows.single().id)
            assertTrue(match.rows.single().lastSaved)
            assertTrue(match.rows.single().preview.length <= 320)
            assertNull(match.next)
        }
}
