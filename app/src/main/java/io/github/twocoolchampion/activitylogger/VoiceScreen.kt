package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.isSystemInDarkTheme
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
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun VoiceScreen(
    status: RecordingStatus,
    saved: RecordingStatus.Saved?,
    entries: List<JournalEntry>,
    editor: NoteEditor?,
    savingNote: Boolean,
    journalUndo: JournalUndo?,
    playingId: String?,
    notice: ScreenNotice?,
    onNewNote: (String?) -> Unit,
    onEditNote: (TextLog) -> Unit,
    onNoteChange: (String) -> Unit,
    onFinishNote: () -> Unit,
    onDelete: (JournalEntry) -> Unit,
    onJournalUndo: (JournalUndo) -> Unit,
    onRecord: () -> Unit,
    onStop: (String) -> Unit,
    onPlay: (String) -> Unit,
    onUndo: (RecordingStatus.Saved) -> Unit,
    onRestore: (String) -> Unit,
    onSettings: () -> Unit,
    onBackup: (() -> Unit)? = null,
    extras: @Composable (() -> Unit)? = null,
) {
    val snackbar = remember { SnackbarHostState() }
    var showTrash by rememberSaveable { mutableStateOf(false) }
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

    val colors = if (isSystemInDarkTheme()) {
        darkColorScheme(primary = Color(0xFF9DD5C5), surface = Color(0xFF131C19))
    } else {
        lightColorScheme(primary = Color(0xFF174E46), surface = Color(0xFFF7F9F6))
    }
    MaterialTheme(colorScheme = colors) {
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
                    Text(
                        if (showTrash) "Trash" else stringResource(R.string.app_name),
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                    )
                    if (!showTrash && onBackup != null) {
                        TextButton(onClick = onBackup) { Text("Backup") }
                    }
                    if (showTrash || restorableEntries.isNotEmpty()) {
                        TextButton(onClick = { showTrash = !showTrash }) {
                            Text(if (showTrash) "Back" else "Trash")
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
                    is RecordingStatus.Recording -> RecordingPanel(status, onStop)
                    RecordingStatus.Saving -> RecordingMessage("Saving voice log…")
                    else -> {
                        if (!showTrash) {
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

                        val visibleEntries = if (showTrash) restorableEntries else entries.filter { it.trashedAtMillis == null }
                        if (visibleEntries.isEmpty()) {
                            Text(
                                if (showTrash) "No logs in Trash." else "No logs yet.",
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 12.dp),
                            )
                            if (!showTrash && entries.isEmpty() && onBackup != null) {
                                TextButton(onClick = onBackup) { Text("Restore from Google Drive") }
                            }
                        } else {
                            JournalList(visibleEntries, playingId, showTrash, onPlay, onEditNote, onDelete, onRestore)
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
private fun RecordingPanel(status: RecordingStatus.Recording, onStop: (String) -> Unit) {
    var elapsed by remember(status.id) {
        mutableLongStateOf(SystemClock.elapsedRealtime() - status.startedAtElapsed)
    }
    LaunchedEffect(status.id) {
        while (true) {
            elapsed = SystemClock.elapsedRealtime() - status.startedAtElapsed
            delay(1_000 - elapsed % 1_000)
        }
    }
    Column(
        Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Recording", style = MaterialTheme.typography.titleLarge)
        Text(durationLabel(elapsed), style = MaterialTheme.typography.displayMedium)
        Button(onClick = { onStop(status.id) }, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.stop_and_save))
        }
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
    playingId: String?,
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
                                Text(if (playingId == entry.id) "Stop" else "Play")
                            }
                        }
                        TextButton(onClick = { onDelete(entry) }) { Text("Move to Trash") }
                    }
                }
            }
            HorizontalDivider()
        }
    }
}

private val dateFormat = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)

private fun durationLabel(durationMillis: Long): String {
    val seconds = durationMillis / 1_000
    return String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
}
