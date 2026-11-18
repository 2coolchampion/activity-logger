package io.github.twocoolchampion.activitylogger

import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReviewJournalTest {
    private val groceries = ReviewItem("groceries", time("2026-11-18T09:42:00Z"), "Buy oat milk", null)
    private val call = ReviewItem("call", time("2026-11-18T22:01:00Z"), null, 21_000)
    private val walk = ReviewItem("walk", time("2026-11-11T06:05:00Z"), "Morning walk", null)
    private val entries = listOf(groceries, walk, call)

    @Test
    fun matchesTermsAcrossTextAndTimestamp() {
        val result = reviewItems(
            entries, "oat 2026-11-18 09:42", ReviewKind.All, emptySet(),
            bookmarkedOnly = false, sinceMillis = null, zone = ZoneOffset.UTC, locale = Locale.US,
        )
        assertEquals(listOf(groceries), result)
    }

    @Test
    fun combinesEntryKindBookmarksAndRecentCutoff() {
        val result = reviewItems(
            entries + groceries.copy(id = "unbookmarked"), "", ReviewKind.Notes,
            setOf(groceries.id, call.id, walk.id),
            bookmarkedOnly = true, sinceMillis = time("2026-11-12T00:00:00Z"),
        )
        assertEquals(listOf(groceries), result)
    }

    @Test
    fun recentCutoffUsesLocalCalendarDays() {
        val now = Instant.parse("2026-11-18T13:15:00Z")
        assertEquals(
            time("2026-11-11T23:00:00Z"),
            reviewWeekStart(now, ZoneId.of("Europe/Budapest")),
        )
    }

    @Test
    fun digestIncludesOnlySelectedTextAndPreservesChronology() {
        val digest = reviewDigest(entries, setOf(call.id, walk.id, groceries.id), ZoneOffset.UTC, Locale.US)
        assertTrue(digest.indexOf("Morning walk") in 0 until digest.indexOf("Buy oat milk"))
        assertFalse(digest.contains(call.reviewTimestamp(ZoneOffset.UTC, Locale.US)))

        val oneNote = reviewDigest(entries, setOf(call.id, walk.id), ZoneOffset.UTC, Locale.US)
        assertTrue(oneNote.contains("Morning walk"))
        assertFalse(oneNote.contains("Buy oat milk"))
        assertEquals("", reviewDigest(entries, setOf(call.id)))
    }

    private fun time(instant: String) = Instant.parse(instant).toEpochMilli()
}
