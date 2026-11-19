package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.rememberDrawerState
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun VoiceScreen(
    status: RecordingStatus,
    saved: RecordingStatus.Saved?,
    entries: List<JournalEntry>,
    editor: NoteEditor?,
    savingNote: Boolean,
    journalUndo: JournalUndo?,
    playback: VoicePlayback,
    notice: ScreenNotice?,
    onNewNote: (String?) -> Unit,
    onEditNote: (TextLog) -> Unit,
    onNoteChange: (String) -> Unit,
    onFinishNote: () -> Unit,
    onDelete: (JournalEntry) -> Unit,
    onJournalUndo: (JournalUndo) -> Unit,
    onRecord: () -> Unit,
    onStop: (String) -> Unit,
    onPause: (String, Boolean) -> Unit,
    onPreview: (String) -> Unit,
    onPlay: (String) -> Unit,
    onUndo: (RecordingStatus.Saved) -> Unit,
    onRestore: (String) -> Unit,
    onSettings: () -> Unit,
    onBackup: (() -> Unit)? = null,
    onAppearance: () -> Unit,
    extras: @Composable (() -> Unit)? = null,
) {
    val snackbar = remember { SnackbarHostState() }
    var showTrash by rememberSaveable { mutableStateOf(false) }
    var showSearch by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val previewOrPlayback by playback.status.collectAsStateWithLifecycle()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val journalVisible = editor == null && status !is RecordingStatus.Recording && status !is RecordingStatus.Paused &&
        status != RecordingStatus.Starting && status != RecordingStatus.Saving
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val recentVoice = saved?.takeIf { journalUndo == null || it.savedAtElapsed >= journalUndo.startedAtMillis }
    val recentJournal = journalUndo?.takeIf { recentVoice == null }
    LaunchedEffect(recentVoice?.id, recentJournal) {
        if (recentJournal != null) {
            val remaining = recentJournal.deadline - SystemClock.elapsedRealtime()
            if (remaining > 0) {
                val result = withTimeoutOrNull(remaining) {
                    snackbar.showSnackbar(
                        if (recentJournal.deleted) "Moved to Trash" else "Note saved",
                        actionLabel = "Undo",
                        duration = SnackbarDuration.Indefinite,
                    )
                }
                if (result == SnackbarResult.ActionPerformed) onJournalUndo(recentJournal)
            }
            return@LaunchedEffect
        }
        if (recentVoice == null) return@LaunchedEffect
        val saved = recentVoice
        val remaining = VoiceUndo.deadline(saved) - SystemClock.elapsedRealtime()
        if (remaining <= 0) return@LaunchedEffect
        val result = withTimeoutOrNull(remaining) {
            snackbar.showSnackbar(
                message = if (saved.interrupted) "Interrupted recording saved" else "Voice log saved",
                actionLabel = "Undo",
                duration = SnackbarDuration.Indefinite,
            )
        }
        if (result == SnackbarResult.ActionPerformed) onUndo(saved)
    }
    LaunchedEffect(entries) {
        while (true) {
            now = System.currentTimeMillis()
            val nextExpiration = entries.asSequence().mapNotNull { it.trashedAtMillis }
                .map { it + VoiceHistory.TRASH_WINDOW_MILLIS }.filter { it > now }.minOrNull() ?: break
            delay(nextExpiration - now)
        }
    }
    val restorableEntries = entries.filter { entry ->
        val trashedAt = entry.trashedAtMillis
        trashedAt != null && trashedAt > VoiceHistory.trashCutoff(now)
    }
    BackHandler(enabled = showTrash && editor == null) { showTrash = false }
    BackHandler(enabled = editor != null && !savingNote, onBack = onFinishNote)

    BackHandler(enabled = showSearch && journalVisible && !showTrash) { showSearch = false; query = "" }
    BackHandler(enabled = drawer.isOpen) { scope.launch { drawer.close() } }
    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = journalVisible,
        drawerContent = {
            ModalDrawerSheet {
                Text("Activity Logger", Modifier.padding(20.dp), style = MaterialTheme.typography.titleLarge)
                if (onBackup != null) TextButton(onClick = {
                    scope.launch { drawer.close(); onBackup() }
                }) { Text("Backup and restore") }
                TextButton(onClick = {
                    scope.launch { drawer.close(); onAppearance() }
                }) { Text("Appearance and previews") }
                TextButton(onClick = {
                    scope.launch { drawer.close(); showTrash = true }
                }) { Text("Trash") }
            }
        },
    ) {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.surface,
            snackbarHost = { SnackbarHost(snackbar) },
        ) { insets ->
            Column(
                modifier = Modifier.fillMaxSize().padding(insets).padding(horizontal = 24.dp)
                    .then(if (editor == null) Modifier else Modifier.imePadding()),
            ) {
                if (editor != null) {
                    NoteEditorPanel(editor, savingNote, notice, onNoteChange, onFinishNote)
                    return@Column
                }
                Row(
                    Modifier.fillMaxWidth().padding(top = 24.dp, bottom = 16.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (journalVisible && !showTrash) IconButton(onClick = { scope.launch { drawer.open() } }) {
                        Icon(painterResource(R.drawable.ic_journal_menu), "Open menu")
                    }
                    Text(
                        if (showTrash) "Trash" else stringResource(R.string.app_name),
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                    )
                    if (showTrash) {
                        TextButton(onClick = { showTrash = false }) { Text("Back") }
                    } else if (journalVisible) {
                        IconButton(onClick = {
                            showSearch = !showSearch
                            if (!showSearch) query = ""
                        }) {
                            Icon(painterResource(R.drawable.ic_journal_search), if (showSearch) "Close search" else "Find logs")
                        }
                    }
                }

                val error = notice?.message ?: (status as? RecordingStatus.Failed)?.message
                if (error != null) {
                    Text(
                        error, color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                    if (notice?.offerSettings == true) {
                        TextButton(onClick = onSettings) { Text("Open app settings") }
                    }
                }

                when (status) {
                    RecordingStatus.Starting -> RecordingMessage("Opening microphone…")
                    is RecordingStatus.Recording -> RecordingPanel(
                        status.id, status, null, playback, null, onPause, onPreview, onStop,
                    )
                    is RecordingStatus.Paused -> RecordingPanel(
                        status.id, null, status, playback,
                        previewOrPlayback?.takeIf { it.id == "preview:${status.id}" }, onPause, onPreview, onStop,
                    )
                    RecordingStatus.Saving -> RecordingMessage("Saving voice log…")
                    else -> {
                        if (!showTrash && showSearch) {
                            val focus = remember { FocusRequester() }
                            val keyboard = LocalSoftwareKeyboardController.current
                            LaunchedEffect(Unit) { focus.requestFocus(); keyboard?.show() }
                            OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth().focusRequester(focus),
                                label = { Text("Search notes or dates") }, singleLine = true)
                        } else if (!showTrash) {
                            Row(
                                Modifier.fillMaxWidth().padding(bottom = 12.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Button(onClick = onRecord, modifier = Modifier.weight(1f)) {
                                    Text(stringResource(R.string.record_voice))
                                }
                                Button(onClick = { onNewNote(null) }, modifier = Modifier.weight(1f)) {
                                    Text(stringResource(R.string.write_note))
                                }
                            }
                            extras?.invoke()
                            Text("History", style = MaterialTheme.typography.titleMedium)
                        } else {
                            Text(
                                "Logs can be restored for 24 hours. Earlier backups may still contain deleted logs.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(bottom = 8.dp),
                            )
                        }

                        val visibleEntries = if (showTrash) restorableEntries else remember(entries, showSearch, query) {
                            entries.filter { entry ->
                                entry.trashedAtMillis == null && (!showSearch || matchesJournalSearch(entry, query))
                            }
                        }
                        if (visibleEntries.isEmpty()) {
                            Text(
                                when {
                                    showTrash -> "No logs in Trash."
                                    showSearch && query.isNotBlank() -> "No matching logs."
                                    else -> "No logs yet."
                                },
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 12.dp),
                            )
                            if (!showTrash && !showSearch && entries.isEmpty() && onBackup != null) {
                                TextButton(onClick = onBackup) { Text("Restore from Google Drive") }
                            }
                        } else {
                            JournalList(visibleEntries, playback, previewOrPlayback, showTrash, onPlay, onEditNote, onDelete, onRestore)
                        }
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
private fun NoteEditorPanel(
    editor: NoteEditor,
    saving: Boolean,
    notice: ScreenNotice?,
    onChange: (String) -> Unit,
    onDone: () -> Unit,
) {
    val focus = remember(editor.id) { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(editor.id) {
        focus.requestFocus()
        keyboard?.show()
    }
    Column(
        Modifier.fillMaxSize().padding(top = 8.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (editor.draft) "Write Note" else "Edit Note",
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.weight(1f),
            )
            TextButton(
                enabled = !saving,
                onClick = onDone,
            ) { Text(if (saving) "Closing…" else "Done") }
        }
        notice?.let { Text(it.message, color = MaterialTheme.colorScheme.error) }
        OutlinedTextField(
            value = editor.text,
            onValueChange = onChange,
            readOnly = saving,
            modifier = Modifier.weight(1f).fillMaxWidth().focusRequester(focus),
            label = { Text("Note") },
        )
    }
}

@Composable
private fun JournalList(
    entries: List<JournalEntry>,
    controls: VoicePlayback,
    playing: PlaybackStatus?,
    showTrash: Boolean,
    onPlay: (String) -> Unit,
    onEdit: (TextLog) -> Unit,
    onDelete: (JournalEntry) -> Unit,
    onRestore: (String) -> Unit,
) {
    LazyColumn(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        items(entries, key = { it.id }) { entry ->
            Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                val date = dateFormat.format(Instant.ofEpochMilli(entry.startedAtMillis).atZone(ZoneId.of(entry.zoneId)))
                val label = when (entry) {
                    is TextLog -> "Note"
                    is VoiceLog -> if (entry.interrupted) "Interrupted recording" else "Voice"
                }
                Text("$label · $date", style = MaterialTheme.typography.labelLarge)
                when (entry) {
                    is TextLog -> Text(
                        entry.text,
                        maxLines = 3,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    is VoiceLog -> Text(
                        "${durationLabel(entry.durationMillis)} · Saved locally",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (showTrash) {
                        TextButton(onClick = { onRestore(entry.id) }) { Text("Restore") }
                    } else {
                        when (entry) {
                            is TextLog -> TextButton(onClick = { onEdit(entry) }) { Text("Open") }
                            is VoiceLog -> TextButton(onClick = { onPlay(entry.id) }) {
                                Text(if (playing?.id == entry.id && playing.playing) "Pause" else "Play")
                            }
                        }
                        TextButton(onClick = { onDelete(entry) }) { Text("Move to Trash") }
                    }
                }
                if (!showTrash && entry is VoiceLog && playing?.id == entry.id) {
                    PlaybackTimeline(playing, controls)
                }
            }
            HorizontalDivider()
        }
    }
}

private val dateFormat = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)

internal fun durationLabel(durationMillis: Long): String {
    val seconds = durationMillis / 1_000
    return String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
}


internal fun matchesJournalSearch(entry: JournalEntry, query: String): Boolean {
    val date = Instant.ofEpochMilli(entry.startedAtMillis).atZone(ZoneId.of(entry.zoneId))
    val corpus = listOf(
        dateFormat.format(date),
        date.toLocalDate().toString(),
        when (entry) {
            is TextLog -> "note ${entry.text}"
            is VoiceLog -> if (entry.interrupted) "voice interrupted recording" else "voice recording"
        },
    )
    return query.trim().split(Regex("""\s+""")).all { term -> corpus.any { it.contains(term, ignoreCase = true) } }
}
