package io.github.twocoolchampion.activitylogger

import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal enum class FeedRange(val label: String) {
    TODAY("Today"),
    TWO_DAYS("Last 2 days"),
    ALL("Show all");

    fun bounds(today: LocalDate, zone: ZoneId): LongRange? {
        if (this == ALL) return null
        val first = if (this == TWO_DAYS) today.minusDays(1) else today
        return first.atStartOfDay(zone).toInstant().toEpochMilli() until
            today.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
    }
}

internal data class FeedPosition(val time: Long, val id: String)

internal data class FeedPage(val rows: List<FeedRow>, val next: FeedPosition?)

internal data class FeedRow(
    val id: String,
    val startedAt: Long,
    val zone: String,
    val trashedAt: Long?,
    val time: Long,
    val lastSaved: Boolean,
    val preview: String,
    val voice: VoiceLog?,
    val createdByLabel: String? = null,
    val createdByClient: String? = null,
) {
    val position
        get() = FeedPosition(time, id)
}

internal fun noteAuthorBadge(createdByLabel: String?, createdByClient: String?): String? {
    val author =
        createdByLabel?.takeIf { it.isNotBlank() }
            ?: createdByClient?.takeIf { it.isNotBlank() }
            ?: return null
    return "Created by $author"
}

internal val feedDateFormat =
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)

private const val PLAYABLE = "state IN ('saved', 'interrupted')"
private const val PAGE_SIZE = 40
private const val PREVIEW_CHARS = 320

internal fun createFeedIndexes(db: SQLiteDatabase) {
    for ((name, condition) in listOf("active" to "IS NULL", "trash" to "IS NOT NULL")) {
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS voice_feed_$name ON voice_logs(started_at DESC, id DESC) " +
                "WHERE trashed_at $condition AND $PLAYABLE"
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS text_feed_$name ON text_logs(updated_at DESC, id DESC) " +
                "WHERE trashed_at $condition"
        )
    }
}

internal class JournalFeed(private val database: () -> SQLiteDatabase) {
    fun voice(id: String): VoiceLog? =
        database()
            .rawQuery(
                "SELECT started_at, duration, zone_id, state FROM voice_logs WHERE id = ? AND $PLAYABLE AND trashed_at IS NULL",
                arrayOf(id),
            )
            .use { rows ->
                if (rows.moveToFirst())
                    VoiceLog(
                        id,
                        rows.getLong(0),
                        rows.getLong(1),
                        rows.getString(2),
                        rows.getString(3) == "interrupted",
                        null,
                    )
                else null
            }

    fun trashIds(): Set<String> =
        database()
            .rawQuery(
                "SELECT id FROM text_logs WHERE trashed_at IS NOT NULL UNION ALL " +
                    "SELECT id FROM voice_logs WHERE trashed_at IS NOT NULL AND $PLAYABLE",
                null,
            )
            .use { rows -> buildSet { while (rows.moveToNext()) add(rows.getString(0)) } }

    fun isEmpty(): Boolean =
        database()
            .rawQuery(
                "SELECT NOT EXISTS(SELECT 1 FROM text_logs) AND NOT EXISTS(SELECT 1 FROM voice_logs)",
                null,
            )
            .use { rows -> rows.moveToFirst() && rows.getInt(0) != 0 }

    suspend fun page(
        bounds: LongRange?,
        trash: Boolean,
        query: String,
        after: FeedPosition?,
    ): FeedPage =
        withContext(Dispatchers.IO) {
            val terms = query.trim().split(Regex("""\s+""")).filter { it.isNotEmpty() }
            val db = database()
            val found = ArrayList<FeedRow>(PAGE_SIZE)
            var cursor = after
            var exhausted = false
            while (found.size < PAGE_SIZE && !exhausted) {
                currentCoroutineContext().ensureActive()
                val bindings = mutableListOf<String>()
                fun condition(column: String): String = buildString {
                    append(if (trash) "trashed_at IS NOT NULL" else "trashed_at IS NULL")
                    if (bounds != null) {
                        append(" AND $column BETWEEN ? AND ?")
                        bindings.add(bounds.first.toString())
                        bindings.add(bounds.last.toString())
                    }
                    cursor?.let {
                        append(" AND ($column, id) < (?, ?)")
                        bindings.add(it.time.toString())
                        bindings.add(it.id)
                    }
                }
                // A page of a normal feed never needs the complete text of even one note.
                // Search scans bounded batches so Unicode and localized date matching stay
                // consistent.
                val noteText = if (terms.isEmpty()) "substr(text, 1, $PREVIEW_CHARS)" else "text"
                val sql =
                    """
                SELECT id, started_at, zone_id, trashed_at, started_at AS feed_time, duration, state,
                    '' AS body, 0 AS legacy, NULL AS created_by_label, NULL AS created_by_client
                FROM voice_logs WHERE ${condition("started_at")} AND $PLAYABLE
                UNION ALL
                SELECT id, started_at, zone_id, trashed_at, updated_at AS feed_time, NULL, NULL,
                    $noteText AS body, legacy_updated_at AS legacy, created_by_label, created_by_client
                FROM text_logs WHERE ${condition("updated_at")}
                ORDER BY feed_time DESC, id DESC LIMIT $PAGE_SIZE
            """
                        .trimIndent()
                db.rawQuery(sql, bindings.toTypedArray()).use { rows ->
                    var scanned = 0
                    while (found.size < PAGE_SIZE && rows.moveToNext()) {
                        currentCoroutineContext().ensureActive()
                        scanned++
                        val body = rows.getString(7)
                        val entry = readRow(rows, body)
                        cursor = entry.position
                        if (terms.isEmpty() || matches(entry, body, terms)) found.add(entry)
                    }
                    exhausted = scanned < PAGE_SIZE && found.size < PAGE_SIZE
                }
            }
            FeedPage(found, if (exhausted) null else cursor)
        }

    private fun readRow(rows: Cursor, body: String): FeedRow {
        val id = rows.getString(0)
        val started = rows.getLong(1)
        val zone = rows.getString(2)
        val trashed = if (rows.isNull(3)) null else rows.getLong(3)
        val voice =
            if (rows.isNull(5)) null
            else
                VoiceLog(
                    id,
                    started,
                    rows.getLong(5),
                    zone,
                    rows.getString(6) == "interrupted",
                    trashed,
                )
        return FeedRow(
            id,
            started,
            zone,
            trashed,
            rows.getLong(4),
            rows.getInt(8) != 0,
            body.take(PREVIEW_CHARS),
            voice,
            createdByLabel = if (rows.isNull(9)) null else rows.getString(9),
            createdByClient = if (rows.isNull(10)) null else rows.getString(10),
        )
    }

    private fun matches(entry: FeedRow, body: String, terms: List<String>): Boolean {
        val zone = ZoneId.of(entry.zone)
        val started = Instant.ofEpochMilli(entry.startedAt).atZone(zone)
        val edited =
            Instant.ofEpochMilli(entry.time)
                .atZone(if (entry.voice == null) ZoneId.systemDefault() else zone)
        val metadata =
            listOfNotNull(
                feedDateFormat.format(started),
                started.toLocalDate().toString(),
                feedDateFormat.format(edited),
                edited.toLocalDate().toString(),
                when {
                    entry.voice == null -> "note"
                    entry.voice.interrupted -> "voice interrupted recording"
                    else -> "voice recording"
                },
                noteAuthorBadge(entry.createdByLabel, entry.createdByClient),
            )
        return terms.all { term ->
            body.contains(term, ignoreCase = true) ||
                metadata.any { it.contains(term, ignoreCase = true) }
        }
    }
}
