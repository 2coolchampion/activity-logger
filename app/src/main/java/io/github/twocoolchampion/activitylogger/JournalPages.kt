package io.github.twocoolchampion.activitylogger

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

internal data class JournalFilters(
    val range: FeedRange,
    val showSearch: Boolean,
    val query: String,
    val trash: Boolean,
) {
    fun pageKey(now: Instant, zone: ZoneId, version: Long): JournalPageKey {
        val bounds =
            if (trash || showSearch) null else range.bounds(now.atZone(zone).toLocalDate(), zone)
        return JournalPageKey(
            bounds,
            trash,
            showSearch,
            if (showSearch && !trash) query else "",
            version,
        )
    }
}

internal data class JournalPageKey(
    val bounds: LongRange?,
    val trash: Boolean,
    val search: Boolean,
    val query: String,
    val version: Long,
)

internal data class JournalSelection(
    val ids: Set<String> = emptySet(),
    val noteIds: Set<String> = emptySet(),
) {
    fun toggle(row: FeedRow): JournalSelection =
        if (row.id in ids) JournalSelection(ids - row.id, noteIds - row.id)
        else JournalSelection(ids + row.id, if (row.voice == null) noteIds + row.id else noteIds)
}

internal data class JournalPageState(
    val rows: List<FeedRow> = emptyList(),
    val next: FeedPosition? = null,
    val complete: Boolean = false,
    val failed: Boolean = false,
    val offerRestore: Boolean = false,
)

/** One paging session per filter, calendar window and feed version. */
internal class JournalPages(
    private val key: JournalPageKey,
    private val read: suspend (JournalPageKey, FeedPosition?) -> FeedPage,
    private val isEmpty: suspend () -> Boolean,
) {
    var state by mutableStateOf(JournalPageState())
        private set

    private var loading = false

    suspend fun loadNext() {
        if (loading || state.complete) return
        loading = true
        state = state.copy(failed = false)
        try {
            val prior = state
            if (prior.next == null && key.query.isNotBlank()) delay(180)
            val page = read(key, prior.next)
            val offerRestore =
                prior.rows.isEmpty() &&
                    page.rows.isEmpty() &&
                    !key.trash &&
                    key.query.isBlank() &&
                    isEmpty()
            currentCoroutineContext().ensureActive()
            state =
                JournalPageState(
                    prior.rows + page.rows,
                    page.next,
                    page.next == null,
                    offerRestore = offerRestore,
                )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            state = state.copy(failed = true)
        } finally {
            loading = false
        }
    }
}
