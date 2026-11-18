package io.github.twocoolchampion.activitylogger

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.time.Instant
import java.time.ZoneId
import java.util.Locale

private const val BOOKMARK_IDS = "bookmarked-log-ids"

// Keep the chooser's text payload comfortably below Android's IPC transaction limit.
private const val MAX_SHARE_LENGTH = 100_000

@Composable
internal fun ReviewTools(items: List<ReviewItem>, onOpen: (String) -> Unit) {
    var finding by rememberSaveable { mutableStateOf(false) }
    val appContext = LocalContext.current.applicationContext
    val preferences = remember(appContext) {
        appContext.getSharedPreferences("journal-review", Context.MODE_PRIVATE)
    }
    var bookmarkedIds by remember(preferences) {
        mutableStateOf(preferences.getStringSet(BOOKMARK_IDS, emptySet()).orEmpty().toSet())
    }

    OutlinedButton(onClick = { finding = true }, modifier = Modifier.fillMaxWidth()) {
        Text("Find logs")
    }
    if (finding) {
        ReviewDialog(
            entries = items,
            bookmarkedIds = bookmarkedIds,
            onBookmark = { id ->
                bookmarkedIds = if (id in bookmarkedIds) bookmarkedIds - id else bookmarkedIds + id
                preferences.edit().putStringSet(BOOKMARK_IDS, bookmarkedIds).apply()
            },
            onDismiss = { finding = false },
            onOpen = { id ->
                finding = false
                onOpen(id)
            },
        )
    }
}

@Composable
private fun ReviewDialog(
    entries: List<ReviewItem>,
    bookmarkedIds: Set<String>,
    onBookmark: (String) -> Unit,
    onDismiss: () -> Unit,
    onOpen: (String) -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    var kind by rememberSaveable { mutableStateOf(ReviewKind.All) }
    var bookmarkedOnly by rememberSaveable { mutableStateOf(false) }
    var recentOnly by rememberSaveable { mutableStateOf(false) }
    var selectedIds by remember { mutableStateOf(emptySet<String>()) }
    var shareError by remember { mutableStateOf<String?>(null) }

    val zone = ZoneId.systemDefault()
    val locale = Locale.getDefault()
    val cutoff = if (recentOnly) reviewWeekStart(Instant.now(), zone) else null
    val matches = remember(entries, query, kind, bookmarkedIds, bookmarkedOnly, cutoff, zone, locale) {
        reviewItems(entries, query, kind, bookmarkedIds, bookmarkedOnly, cutoff, zone, locale)
    }
    val selectedNotes = remember(entries, selectedIds) {
        entries.filter { it.text != null && it.id in selectedIds }
    }
    val context = LocalContext.current

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val focus = LocalFocusManager.current
        Surface(modifier = Modifier.fillMaxSize()) {
            Column(
                modifier = Modifier.fillMaxSize().safeDrawingPadding().imePadding().padding(horizontal = 16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Find logs", style = MaterialTheme.typography.headlineSmall)
                    TextButton(onClick = onDismiss) { Text("Done") }
                }
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("Search notes or dates") },
                    placeholder = { Text("For example, groceries or 2026-11-18") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
                )
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    ReviewKind.entries.forEach { choice ->
                        FilterChip(
                            selected = kind == choice,
                            onClick = {
                                kind = choice
                                focus.clearFocus()
                            },
                            label = { Text(choice.label) },
                        )
                    }
                    FilterChip(
                        selected = bookmarkedOnly,
                        onClick = {
                            bookmarkedOnly = !bookmarkedOnly
                            focus.clearFocus()
                        },
                        label = { Text("Bookmarks") },
                    )
                    FilterChip(
                        selected = recentOnly,
                        onClick = {
                            recentOnly = !recentOnly
                            focus.clearFocus()
                        },
                        label = { Text("Last 7 days") },
                    )
                }

                LazyColumn(Modifier.weight(1f)) {
                    if (matches.isEmpty()) {
                        item {
                            Text(
                                if (entries.isEmpty()) "No logs yet." else "No matching logs.",
                                modifier = Modifier.padding(vertical = 16.dp),
                            )
                        }
                    }
                    items(matches, key = { it.id }) { entry ->
                        ReviewResult(
                            entry = entry,
                            bookmarked = entry.id in bookmarkedIds,
                            selected = entry.id in selectedIds,
                            onOpen = { onOpen(entry.id) },
                            onBookmark = { onBookmark(entry.id) },
                            onSelect = {
                                selectedIds = if (entry.id in selectedIds) selectedIds - entry.id else selectedIds + entry.id
                                shareError = null
                            },
                        )
                    }
                }

                if (selectedNotes.isNotEmpty()) {
                    shareError?.let { error ->
                        Text(
                            error,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(onClick = {
                            selectedIds = emptySet()
                            shareError = null
                        }) {
                            Text("Clear")
                        }
                        Button(onClick = {
                            val digest = reviewDigest(selectedNotes, selectedIds, zone, locale)
                            shareError = shareReviewDigest(context, digest)
                        }) {
                            val count = selectedNotes.size
                            Text(if (count == 1) "Share 1 note" else "Share $count notes")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReviewResult(
    entry: ReviewItem,
    bookmarked: Boolean,
    selected: Boolean,
    onOpen: () -> Unit,
    onBookmark: () -> Unit,
    onSelect: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
        Text(
            entry.text?.lineSequence()?.firstOrNull(String::isNotBlank)?.trim() ?: "Voice recording",
            style = MaterialTheme.typography.bodyLarge,
            overflow = TextOverflow.Ellipsis,
            maxLines = 2,
        )
        val duration = entry.durationMillis?.let { millis ->
            val seconds = millis / 1_000
            " · " + String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
        }.orEmpty()
        Text(
            entry.reviewTimestamp() + duration,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TextButton(onClick = onOpen) { Text(if (entry.text == null) "Play" else "Open note") }
            TextButton(onClick = onBookmark) { Text(if (bookmarked) "Unbookmark" else "Bookmark") }
            if (entry.text != null) {
                FilterChip(
                    selected = selected,
                    onClick = onSelect,
                    label = { Text(if (selected) "Included" else "Include in share") },
                )
            }
        }
        HorizontalDivider()
    }
}

private fun shareReviewDigest(context: Context, digest: String): String? {
    if (digest.isEmpty()) return "Select a note to share."
    if (digest.length > MAX_SHARE_LENGTH) return "Select fewer notes to share at once."
    val intent = Intent(Intent.ACTION_SEND).setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, digest)
    return try {
        context.startActivity(Intent.createChooser(intent, null))
        null
    } catch (_: ActivityNotFoundException) {
        "No app is available to share these notes."
    }
}
