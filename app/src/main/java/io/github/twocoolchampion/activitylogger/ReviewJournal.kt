package io.github.twocoolchampion.activitylogger

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

internal data class ReviewItem(
    val id: String,
    val timestampMillis: Long,
    val text: String?,
    val durationMillis: Long?,
)

internal enum class ReviewKind(val label: String) {
    All("All"),
    Notes("Notes"),
    Voice("Voice"),
}

private val reviewDate = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
private val reviewTime = DateTimeFormatter.ofPattern("HH:mm")

internal fun reviewItems(
    items: List<ReviewItem>,
    query: String,
    kind: ReviewKind,
    bookmarkedIds: Set<String>,
    bookmarkedOnly: Boolean,
    sinceMillis: Long?,
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = Locale.getDefault(),
): List<ReviewItem> {
    val terms = query.trim().lowercase(locale).split(Regex("\\s+")).filter(String::isNotBlank)
    return items.asSequence()
        .filter { item ->
            val kindMatches = when (kind) {
                ReviewKind.All -> true
                ReviewKind.Notes -> item.text != null
                ReviewKind.Voice -> item.text == null
            }
            kindMatches && (!bookmarkedOnly || item.id in bookmarkedIds) &&
                (sinceMillis == null || item.timestampMillis >= sinceMillis) &&
                item.matchesReviewQuery(terms, zone, locale)
        }
        .sortedByDescending(ReviewItem::timestampMillis)
        .toList()
}

internal fun reviewWeekStart(now: Instant, zone: ZoneId): Long =
    now.atZone(zone).toLocalDate().minusDays(6).atStartOfDay(zone).toInstant().toEpochMilli()

private fun ReviewItem.matchesReviewQuery(terms: List<String>, zone: ZoneId, locale: Locale): Boolean {
    if (terms.isEmpty()) return true
    val timestamp = Instant.ofEpochMilli(timestampMillis).atZone(zone)
    val searchText = listOfNotNull(
        text,
        if (text == null) "voice recording" else "text note",
        DateTimeFormatter.ISO_LOCAL_DATE.format(timestamp),
        reviewTime.format(timestamp),
        reviewDate.withLocale(locale).format(timestamp),
    ).joinToString(" ").lowercase(locale)
    return terms.all(searchText::contains)
}

internal fun ReviewItem.reviewTimestamp(
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = Locale.getDefault(),
): String = reviewDate.withLocale(locale).format(Instant.ofEpochMilli(timestampMillis).atZone(zone))

internal fun reviewDigest(
    items: List<ReviewItem>,
    selectedIds: Set<String>,
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = Locale.getDefault(),
): String = items.asSequence()
    .filter { it.id in selectedIds && it.text != null }
    .sortedBy(ReviewItem::timestampMillis)
    .joinToString("\n\n") { item -> "${item.reviewTimestamp(zone, locale)}\n${item.text}" }
