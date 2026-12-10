package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.util.Locale

internal data class VoiceScreenState(
    val recording: RecordingStatus,
    val recordingElapsed: Long,
    val recordingLevels: List<Float>,
    val playing: PlaybackStatus?,
    val waveform: List<Float>,
    val notice: ScreenNotice?,
    val filters: JournalFilters,
    val pageKey: JournalPageKey,
    val page: JournalPageState,
    val selection: JournalSelection,
    val trashCutoff: Long,
    val discardId: String?,
)

internal sealed interface VoiceScreenEvent {
    data object OpenMenu : VoiceScreenEvent

    data object OpenSettings : VoiceScreenEvent

    data object CloseSearch : VoiceScreenEvent

    data class Search(val query: String) : VoiceScreenEvent

    data class SetRange(val range: FeedRange) : VoiceScreenEvent

    data object CloseTrash : VoiceScreenEvent

    data object ClearSelection : VoiceScreenEvent

    data object SelectAllTrash : VoiceScreenEvent

    data object DeleteSelection : VoiceScreenEvent

    data object ShareSelection : VoiceScreenEvent

    data class ToggleSelection(val row: FeedRow) : VoiceScreenEvent

    data class OpenRow(val row: FeedRow) : VoiceScreenEvent

    data class Restore(val id: String) : VoiceScreenEvent

    data class Play(val id: String) : VoiceScreenEvent

    data class Seek(val position: Long) : VoiceScreenEvent

    data class StopRecording(val id: String) : VoiceScreenEvent

    data class PauseRecording(val id: String, val resume: Boolean) : VoiceScreenEvent

    data class PreviewRecording(val id: String) : VoiceScreenEvent

    data class SeekRecording(val id: String, val position: Long) : VoiceScreenEvent

    data class ReviewDiscard(val id: String) : VoiceScreenEvent

    data object CancelDiscard : VoiceScreenEvent

    data class Discard(val id: String) : VoiceScreenEvent

    data object RetryPage : VoiceScreenEvent

    data class Viewport(val voices: List<VoiceLog>, val atEnd: Boolean) : VoiceScreenEvent

    data object OpenBackup : VoiceScreenEvent
}

@Composable
internal fun VoiceScreen(state: VoiceScreenState, onEvent: (VoiceScreenEvent) -> Unit) {
    val status = state.recording
    state.discardId?.let { id ->
        AlertDialog(
            onDismissRequest = { onEvent(VoiceScreenEvent.CancelDiscard) },
            title = { Text("Discard this recording?") },
            text = { Text("The current recording will be deleted.") },
            confirmButton = {
                TextButton(onClick = { onEvent(VoiceScreenEvent.Discard(id)) }) { Text("Discard") }
            },
            dismissButton = {
                TextButton(onClick = { onEvent(VoiceScreenEvent.CancelDiscard) }) {
                    Text(if (status is RecordingStatus.Paused) "Keep paused" else "Keep recording")
                }
            },
        )
    }
    Column(
        Modifier.fillMaxSize()
            .padding(horizontal = 12.dp)
            .then(if (state.filters.showSearch) Modifier.imePadding() else Modifier)
    ) {
        val error = state.notice?.message ?: (status as? RecordingStatus.Failed)?.message
        if (error != null) {
            Text(
                error,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(bottom = 8.dp),
            )
            if (state.notice?.offerSettings == true) {
                TextButton(onClick = { onEvent(VoiceScreenEvent.OpenSettings) }) {
                    Text("Open app settings")
                }
            }
        }
        when (status) {
            is RecordingStatus.Starting -> {
                TextButton(onClick = { onEvent(VoiceScreenEvent.ReviewDiscard(status.id)) }) {
                    Text("Discard recording")
                }
                RecordingMessage("Opening microphone…")
            }
            is RecordingStatus.Recording,
            is RecordingStatus.Paused -> {
                val paused = status as? RecordingStatus.Paused
                val id = paused?.id ?: (status as RecordingStatus.Recording).id
                RecordingPanel(
                    id,
                    paused,
                    state.playing?.takeIf { it.id == "preview:$id" },
                    state.recordingElapsed,
                    state.recordingLevels,
                    onPause = { log, resume ->
                        onEvent(VoiceScreenEvent.PauseRecording(log, resume))
                    },
                    onPreview = { onEvent(VoiceScreenEvent.PreviewRecording(it)) },
                    onSeek = { log, position ->
                        onEvent(VoiceScreenEvent.SeekRecording(log, position))
                    },
                    onStop = { onEvent(VoiceScreenEvent.StopRecording(it)) },
                    onDiscard = { onEvent(VoiceScreenEvent.ReviewDiscard(id)) },
                )
            }
            RecordingStatus.Saving -> RecordingMessage("Saving voice log…")
            else -> {
                JournalHeader(state, onEvent)
                key(state.pageKey) { JournalRows(state, onEvent) }
            }
        }
    }
}

@Composable
private fun JournalHeader(state: VoiceScreenState, onEvent: (VoiceScreenEvent) -> Unit) {
    Column {
        val filters = state.filters
        val selection = state.selection
        when {
            selection.ids.isNotEmpty() -> {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    JournalBackButton { onEvent(VoiceScreenEvent.ClearSelection) }
                    Text("${selection.ids.size} selected", Modifier.weight(1f))
                    if (filters.trash) {
                        TextButton(onClick = { onEvent(VoiceScreenEvent.SelectAllTrash) }) {
                            Text("Select all")
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Button(onClick = { onEvent(VoiceScreenEvent.DeleteSelection) }) {
                        Text(if (filters.trash) "Delete permanently" else "Move to Trash")
                    }
                    if (!filters.trash && selection.noteIds.isNotEmpty()) {
                        TextButton(onClick = { onEvent(VoiceScreenEvent.ShareSelection) }) {
                            Text("Share with agents")
                        }
                    }
                }
            }
            filters.trash -> {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    JournalBackButton { onEvent(VoiceScreenEvent.CloseTrash) }
                    Text("Trash", style = MaterialTheme.typography.titleLarge)
                }
                Text(
                    "Logs can be restored for 24 hours. Earlier backups may still contain deleted logs.",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            filters.showSearch -> {
                val focus = remember { FocusRequester() }
                val keyboard = LocalSoftwareKeyboardController.current
                LaunchedEffect(Unit) {
                    focus.requestFocus()
                    keyboard?.show()
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    JournalBackButton { onEvent(VoiceScreenEvent.CloseSearch) }
                    OutlinedTextField(
                        filters.query,
                        { onEvent(VoiceScreenEvent.Search(it)) },
                        Modifier.weight(1f).focusRequester(focus),
                        label = { Text("Search all notes or dates") },
                        singleLine = true,
                    )
                }
            }
            else -> {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(
                        onClick = { onEvent(VoiceScreenEvent.OpenMenu) },
                        modifier = Modifier.size(36.dp),
                    ) {
                        Icon(painterResource(R.drawable.ic_journal_menu), "Open journal menu")
                    }
                    for (choice in FeedRange.entries) {
                        FilterChip(
                            selected = filters.range == choice,
                            onClick = { onEvent(VoiceScreenEvent.SetRange(choice)) },
                            label = { Text(choice.label) },
                            modifier =
                                if (choice == FeedRange.TODAY)
                                    Modifier.semantics {
                                        customActions =
                                            listOf(
                                                CustomAccessibilityAction("Open menu") {
                                                    onEvent(VoiceScreenEvent.OpenMenu)
                                                    true
                                                }
                                            )
                                    }
                                else Modifier,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun RecordingMessage(text: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.titleLarge)
    }
}

@Composable
private fun JournalRows(state: VoiceScreenState, onEvent: (VoiceScreenEvent) -> Unit) {
    Column {
        val page = state.page
        val showTrash = state.filters.trash
        val selected = state.selection.ids
        val entries = page.rows
        if (page.failed) {
            TextButton(onClick = { onEvent(VoiceScreenEvent.RetryPage) }) {
                Text("Couldn’t load logs. Retry")
            }
        }
        val listState = rememberLazyListState()
        val dispatch by rememberUpdatedState(onEvent)
        LaunchedEffect(listState, entries) {
            snapshotFlow {
                    val visible = listState.layoutInfo.visibleItemsInfo
                    VoiceScreenEvent.Viewport(
                        visible.mapNotNull { entries.getOrNull(it.index)?.voice },
                        visible.lastOrNull()?.index?.let { it >= entries.lastIndex } == true,
                    )
                }
                .collect { dispatch(it) }
        }
        if (entries.isEmpty()) {
            if (page.complete) {
                Text(
                    when {
                        showTrash -> "No logs in Trash."
                        state.pageKey.query.isNotBlank() -> "No matching logs."
                        state.pageKey.bounds != null -> "No logs in this date range."
                        else -> "No logs yet."
                    },
                    Modifier.padding(top = 12.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (page.offerRestore) {
                    TextButton(onClick = { onEvent(VoiceScreenEvent.OpenBackup) }) {
                        Text("Restore from Google Drive")
                    }
                }
            } else if (!page.failed) {
                CircularProgressIndicator(Modifier.padding(12.dp))
            }
            return@Column
        }
        LazyColumn(
            Modifier.fillMaxWidth(),
            contentPadding =
                PaddingValues(
                    top = 4.dp,
                    bottom =
                        if (!showTrash && !state.filters.showSearch && selected.isEmpty()) 88.dp
                        else 8.dp,
                ),
            state = listState,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(entries, key = { it.id }) { entry ->
                val selecting = selected.isNotEmpty()
                val voice = entry.voice
                val preview =
                    state.playing?.takeIf {
                        !selecting && !showTrash && it.id == entry.id && voice != null
                    }
                val zone = if (voice == null) ZoneId.systemDefault() else ZoneId.of(entry.zone)
                val latest = Instant.ofEpochMilli(entry.time).atZone(zone)
                val date = feedDateFormat.format(latest)
                val label =
                    when {
                        voice != null -> date
                        entry.lastSaved -> "Last saved $date"
                        else -> "Edited $date"
                    }
                Card(
                    Modifier.fillMaxWidth()
                        .combinedClickable(
                            onClickLabel =
                                when {
                                    selecting || showTrash -> "Select log"
                                    voice == null -> "Open note"
                                    else -> "Open audio player"
                                },
                            onLongClickLabel = "Select log",
                            onLongClick = { onEvent(VoiceScreenEvent.ToggleSelection(entry)) },
                            onClick = {
                                if (selecting || showTrash)
                                    onEvent(VoiceScreenEvent.ToggleSelection(entry))
                                else onEvent(VoiceScreenEvent.OpenRow(entry))
                            },
                        )
                ) {
                    Row(
                        Modifier.fillMaxWidth()
                            .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (selecting)
                            Checkbox(checked = entry.id in selected, onCheckedChange = null)
                        Column(Modifier.weight(1f)) {
                            Text(label, style = MaterialTheme.typography.labelLarge)
                            if (voice?.interrupted == true) {
                                Text("Interrupted", style = MaterialTheme.typography.bodySmall)
                            }
                            if (voice == null) {
                                val started =
                                    Instant.ofEpochMilli(entry.startedAt)
                                        .atZone(ZoneId.of(entry.zone))
                                if (started.toLocalDate() != latest.toLocalDate()) {
                                    Text(
                                        "Started ${feedDateFormat.format(started)}",
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                }
                                noteAuthorBadge(entry.createdByLabel, entry.createdByClient)?.let {
                                    badge ->
                                    Text(
                                        badge,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                }
                                Text(
                                    entry.preview,
                                    maxLines = 3,
                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            } else if (selecting || showTrash) {
                                Text(
                                    durationLabel(voice.durationMillis),
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            }
                        }
                        if (
                            !selecting && showTrash && (entry.trashedAt ?: 0L) > state.trashCutoff
                        ) {
                            TextButton(onClick = { onEvent(VoiceScreenEvent.Restore(entry.id)) }) {
                                Text("Restore")
                            }
                        } else if (!selecting && !showTrash && voice != null) {
                            val duration =
                                preview?.durationMillis?.takeIf { it > 0 } ?: voice.durationMillis
                            FilledTonalButton(
                                onClick = { onEvent(VoiceScreenEvent.Play(entry.id)) }
                            ) {
                                PlayPauseIcon(
                                    preview?.playing == true,
                                    if (preview?.playing == true) "Pause quick preview"
                                    else "Play quick preview",
                                )
                                Text(
                                    if (preview == null) durationLabel(duration)
                                    else
                                        "${durationLabel(preview.positionMillis)} / ${durationLabel(duration)}",
                                    Modifier.padding(start = 4.dp),
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                    if (preview != null && voice != null) {
                        val duration =
                            preview.durationMillis.takeIf { it > 0 } ?: voice.durationMillis
                        Column(
                            Modifier.fillMaxWidth()
                                .padding(start = 12.dp, end = 12.dp, bottom = 8.dp)
                        ) {
                            Waveform(
                                state.waveform,
                                preview.positionMillis,
                                duration,
                                { onEvent(VoiceScreenEvent.Seek(it)) },
                                height = 58.dp,
                                timelineDescription = "Quick playback timeline",
                            )
                        }
                    }
                }
            }
            if (page.next != null && !page.failed) {
                item { CircularProgressIndicator(Modifier.padding(12.dp)) }
            }
        }
    }
}

internal fun durationLabel(durationMillis: Long): String {
    val seconds = durationMillis / 1_000
    return String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
}
