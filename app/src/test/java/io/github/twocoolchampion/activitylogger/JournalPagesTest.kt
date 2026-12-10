package io.github.twocoolchampion.activitylogger

import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JournalPagesTest {
    private val zone = ZoneId.of("Europe/Zagreb")
    private val midnight = Instant.parse("2026-03-29T22:00:00Z")
    private val filters =
        JournalFilters(FeedRange.TODAY, showSearch = false, query = "", trash = false)

    @Test
    fun `local midnight changes the page key after a 23-hour day`() {
        val before = filters.pageKey(midnight.minusMillis(1), zone, version = 1)
        val after = filters.pageKey(midnight, zone, version = 1)
        assertEquals(
            23 * 60 * 60 * 1_000L,
            checkNotNull(before.bounds).let { it.last - it.first + 1 },
        )
        assertEquals(midnight.toEpochMilli() - 1, checkNotNull(before.bounds).last)
        assertEquals(midnight.toEpochMilli(), checkNotNull(after.bounds).first)
        assertNotEquals(before, after)
        assertNotEquals(after, filters.pageKey(midnight, zone, version = 2))
    }

    @Test
    fun `search uses all dates and Trash overrides the search until closed`() {
        val search = filters.copy(showSearch = true, query = "Lunch")
        val keys =
            listOf(search, search.copy(trash = true), search).map { it.pageKey(midnight, zone, 1) }
        assertTrue(keys.all { it.bounds == null })
        assertEquals(listOf("Lunch", "", "Lunch"), keys.map { it.query })
        assertEquals(listOf(false, true, false), keys.map { it.trash })
        assertEquals(keys.first(), keys.last())
    }

    @Test
    fun `disposing a page request on feed invalidation discards late results`() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val respond = CompletableDeferred<FeedPage>()
        val old =
            JournalPages(
                filters.pageKey(midnight, zone, 1),
                read = { _, _ ->
                    withContext(NonCancellable) {
                        started.complete(Unit)
                        respond.await()
                    }
                },
                isEmpty = { false },
            )
        val request = launch { old.loadNext() }
        started.await()
        val current =
            JournalPages(
                filters.pageKey(midnight, zone, 2),
                read = { _, _ -> FeedPage(listOf(row("current")), null) },
                isEmpty = { false },
            )
        current.loadNext()
        request.cancel()
        respond.complete(FeedPage(listOf(row("stale")), null))
        request.cancelAndJoin()
        assertTrue(old.state.rows.isEmpty())
        assertFalse(old.state.failed)
        assertEquals(listOf("current"), current.state.rows.map { it.id })
    }

    @Test
    fun `retry preserves the prior rows and continues from their last cursor`() = runBlocking {
        val first = row("first")
        val second = row("second")
        val requested = mutableListOf<FeedPosition?>()
        val pages =
            JournalPages(
                filters.pageKey(midnight, zone, 1),
                read = { _, after ->
                    requested += after
                    when (requested.size) {
                        1 -> FeedPage(listOf(first), first.position)
                        2 -> error("Read interrupted")
                        else -> FeedPage(listOf(second), null)
                    }
                },
                isEmpty = { false },
            )
        pages.loadNext()
        pages.loadNext()
        assertTrue(pages.state.failed)
        assertEquals(listOf(first), pages.state.rows)
        pages.loadNext()
        assertEquals(listOf(null, first.position, first.position), requested)
        assertEquals(listOf(first, second), pages.state.rows)
        assertTrue(pages.state.complete)
        assertFalse(pages.state.failed)
        assertNull(pages.state.next)
    }

    @Test
    fun `empty search or Trash never offers restore and voice selection stays out of sharing`() =
        runBlocking {
            val scenarios =
                listOf(
                    filters,
                    filters.copy(showSearch = true, query = "Lunch"),
                    filters.copy(trash = true),
                )
            val results =
                scenarios.map { scenario ->
                    val pages =
                        JournalPages(
                            scenario.pageKey(midnight, zone, 1),
                            read = { _, _ -> FeedPage(emptyList(), null) },
                            isEmpty = { true },
                        )
                    pages.loadNext()
                    pages.state.offerRestore
                }
            assertEquals(listOf(true, false, false), results)
            val note = row("note")
            val voice = row("voice").copy(voice = VoiceLog("voice", 100L, 10L, "UTC", false, null))
            val selected = JournalSelection().toggle(note).toggle(voice)
            assertEquals(setOf("note", "voice"), selected.ids)
            assertEquals(setOf("note"), selected.noteIds)
            assertEquals(JournalSelection(setOf("voice")), selected.toggle(note))
        }

    private fun row(id: String) = FeedRow(id, 100L, "UTC", null, 100L, false, id, null)
}
