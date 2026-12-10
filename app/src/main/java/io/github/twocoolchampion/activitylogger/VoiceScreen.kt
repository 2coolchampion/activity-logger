package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun VoiceScreen(
    status: RecordingStatus,
    saved: RecordingStatus.Saved?,
    history: VoiceHistory,
    noteSharing: NoteSharing?,
    editor: NoteEditor?,
    savingNote: Boolean,
    journalUndo: JournalUndo?,
    playback: VoicePlayback,
    waveformFile: (String) -> File,
    waveforms: VoiceWaveforms,
    notice: ScreenNotice?,
    onNewNote: (String?) -> Unit,
    onEditNote: (String) -> Unit,
    onNoteChange: (NoteEditor, String, String, Int?, Int?) -> Unit,
    loadHistory: suspend (String) -> List<NoteChange>,
    onFinishNote: () -> Unit,
    onMoveToTrash: (Set<String>) -> Unit,
    onDeletePermanently: (Set<String>) -> Unit,
    onOpenVoice: (VoiceLog) -> Unit,
    onJournalUndo: (JournalUndo) -> Unit,
    onRecord: (() -> Unit)?,
    onStop: (String) -> Unit,
    onPause: (String, Boolean) -> Unit,
    onPreview: (String) -> Unit,
    onPreviewSeek: (String, Long) -> Unit,
    onDiscardRecording: (String) -> Unit,
    onPlay: (String) -> Unit,
    onUndo: (RecordingStatus.Saved) -> Unit,
    onRestore: (String) -> Unit,
    onSettings: () -> Unit,
    onBackup: (() -> Unit)? = null,
    onFirstPhoneStaging: (() -> Unit)? = null,
    onAppearance: (() -> Unit)?,
    onHistorySettings: (() -> Unit)?,
    extras: @Composable (() -> Unit)? = null,
) {
    val snackbar = remember { SnackbarHostState() }
    var showTrash by rememberSaveable { mutableStateOf(false) }
    var showSearch by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var range by rememberSaveable { mutableStateOf(FeedRange.TODAY) }
    var selection by remember { mutableStateOf(emptyMap<String, Boolean>()) }
    val selectedIds = selection.keys
    val selectedNotes = selection.filterValues { it }.keys
    var shareIds by remember { mutableStateOf<Set<String>?>(null) }
    var showSharedNotes by remember { mutableStateOf(false) }
    val feedVersion by history.feedVersion.collectAsStateWithLifecycle()
    var discardId by rememberSaveable { mutableStateOf<String?>(null) }
    val keyboard = LocalSoftwareKeyboardController.current
    val previewOrPlayback by playback.status.collectAsStateWithLifecycle()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val recordingId =
        when (status) {
            is RecordingStatus.Starting -> status.id
            is RecordingStatus.Recording -> status.id
            is RecordingStatus.Paused -> status.id
            else -> null
        }
    val journalVisible = editor == null && recordingId == null && status != RecordingStatus.Saving
    val selecting = journalVisible && selectedIds.isNotEmpty()
    val recentVoice =
        saved?.takeIf { journalUndo == null || it.savedAtElapsed >= journalUndo.startedAtMillis }
    val recentJournal = journalUndo?.takeIf { recentVoice == null }
    LaunchedEffect(recentVoice?.id, recentJournal) {
        if (recentJournal != null) {
            val remaining = recentJournal.deadline - SystemClock.elapsedRealtime()
            if (remaining > 0) {
                val result =
                    withTimeoutOrNull(remaining) {
                        snackbar.showSnackbar(
                            when {
                                !recentJournal.deleted -> "Note saved"
                                recentJournal.ids.size == 1 -> "Moved to Trash"
                                else -> "${recentJournal.ids.size} logs moved to Trash"
                            },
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
        val result =
            withTimeoutOrNull(remaining) {
                snackbar.showSnackbar(
                    message =
                        if (saved.interrupted) "Interrupted recording saved" else "Voice log saved",
                    actionLabel = "Undo",
                    duration = SnackbarDuration.Indefinite,
                )
            }
        if (result == SnackbarResult.ActionPerformed) onUndo(saved)
    }
    LaunchedEffect(feedVersion) { selection = emptyMap() }
    LaunchedEffect(journalVisible) { if (!journalVisible && !drawer.isClosed) drawer.close() }
    fun toggleSelection(row: FeedRow) {
        keyboard?.hide()
        selection =
            if (row.id in selection) selection - row.id
            else selection + (row.id to (row.voice == null))
    }
    fun closeSearch() {
        keyboard?.hide()
        showSearch = false
        query = ""
    }

    BackHandler(enabled = showTrash && journalVisible && !selecting) { showTrash = false }
    BackHandler(enabled = editor != null, onBack = { if (!savingNote) onFinishNote() })
    BackHandler(
        enabled = showSearch && journalVisible && !showTrash && !selecting,
        onBack = ::closeSearch,
    )
    BackHandler(enabled = selecting) { selection = emptyMap() }
    BackHandler(enabled = editor == null && recordingId != null) { discardId = recordingId }
    BackHandler(enabled = drawer.isOpen) { scope.launch { drawer.close() } }
    if (noteSharing != null) {
        shareIds?.let { ids ->
            ShareNotesDialog(
                ids,
                history,
                noteSharing,
                onDismiss = { shareIds = null },
                onShared = { count ->
                    shareIds = null
                    selection = emptyMap()
                    scope.launch {
                        snackbar.showSnackbar(
                            if (count == 1) "Note shared" else "$count notes shared"
                        )
                    }
                },
            )
        }
        if (showSharedNotes) SharedNotesDialog(noteSharing, onDismiss = { showSharedNotes = false })
    }
    if (discardId != null && discardId == recordingId) {
        AlertDialog(
            onDismissRequest = { discardId = null },
            title = { Text("Discard this recording?") },
            text = { Text("The current recording will be deleted.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        discardId = null
                        recordingId?.let(onDiscardRecording)
                    }
                ) {
                    Text("Discard")
                }
            },
            dismissButton = {
                TextButton(onClick = { discardId = null }) {
                    Text(if (status is RecordingStatus.Paused) "Keep paused" else "Keep recording")
                }
            },
        )
    }
    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = journalVisible && !selecting,
        drawerContent = {
            ModalDrawerSheet {
                Text(
                    "Activity Logger",
                    Modifier.padding(20.dp),
                    style = MaterialTheme.typography.titleLarge,
                )
                if (onBackup != null)
                    TextButton(
                        onClick = {
                            scope.launch {
                                drawer.close()
                                onBackup()
                            }
                        }
                    ) {
                        Text("Backup and restore")
                    }
                if (noteSharing != null)
                    TextButton(
                        onClick = {
                            scope.launch {
                                drawer.close()
                                showSharedNotes = true
                            }
                        }
                    ) {
                        Text("Shared notes")
                    }
                if (onAppearance != null)
                    TextButton(
                        onClick = {
                            scope.launch {
                                drawer.close()
                                onAppearance()
                            }
                        }
                    ) {
                        Text("Appearance and previews")
                    }
                TextButton(
                    onClick = {
                        scope.launch {
                            drawer.close()
                            showTrash = true
                        }
                    }
                ) {
                    Text("Trash")
                }
                if (onHistorySettings != null)
                    TextButton(
                        onClick = {
                            scope.launch {
                                drawer.close()
                                onHistorySettings()
                            }
                        }
                    ) {
                        Text("Note history")
                    }
                if (onFirstPhoneStaging != null)
                    TextButton(
                        onClick = {
                            scope.launch {
                                drawer.close()
                                onFirstPhoneStaging()
                            }
                        }
                    ) {
                        Text("Cloud sync")
                    }
                if (extras != null) Box(Modifier.padding(horizontal = 16.dp)) { extras() }
            }
        },
    ) {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.surface,
            snackbarHost = { SnackbarHost(snackbar) },
            floatingActionButton = {
                if (journalVisible && !showTrash && !showSearch && !selecting) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        FloatingActionButton(
                            onClick = { showSearch = true },
                            shape = CircleShape,
                            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                        ) {
                            Icon(painterResource(R.drawable.ic_journal_search), "Search all logs")
                        }
                        FloatingActionButton(onClick = { onNewNote(null) }, shape = CircleShape) {
                            Icon(painterResource(R.drawable.ic_edit_note), "Add text note")
                        }
                        if (onRecord != null)
                            FloatingActionButton(onClick = onRecord, shape = CircleShape) {
                                Icon(painterResource(R.drawable.ic_microphone), "Add voice note")
                            }
                    }
                }
            },
        ) { insets ->
            if (editor != null) {
                Column(
                    Modifier.fillMaxSize().padding(insets).consumeWindowInsets(insets).imePadding()
                ) {
                    NoteEditorPanel(
                        editor,
                        savingNote,
                        notice,
                        onNoteChange,
                        onFinishNote,
                        loadHistory,
                    )
                }
                return@Scaffold
            }
            Column(
                modifier =
                    Modifier.fillMaxSize()
                        .padding(insets)
                        .consumeWindowInsets(insets)
                        .padding(horizontal = 12.dp)
                        .then(if (showSearch) Modifier.imePadding() else Modifier)
            ) {
                val error = notice?.message ?: (status as? RecordingStatus.Failed)?.message
                if (error != null) {
                    Text(
                        error,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                    if (notice?.offerSettings == true) {
                        TextButton(onClick = onSettings) { Text("Open app settings") }
                    }
                }

                when (status) {
                    is RecordingStatus.Starting -> {
                        TextButton(onClick = { discardId = status.id }) {
                            Text("Discard recording")
                        }
                        RecordingMessage("Opening microphone…")
                    }
                    is RecordingStatus.Recording ->
                        RecordingPanel(
                            status.id,
                            status,
                            null,
                            null,
                            onPause,
                            onPreview,
                            onPreviewSeek,
                            onStop,
                            onDiscard = { discardId = status.id },
                        )
                    is RecordingStatus.Paused ->
                        RecordingPanel(
                            status.id,
                            null,
                            status,
                            previewOrPlayback?.takeIf { it.id == "preview:${status.id}" },
                            onPause,
                            onPreview,
                            onPreviewSeek,
                            onStop,
                            onDiscard = { discardId = status.id },
                        )
                    RecordingStatus.Saving -> RecordingMessage("Saving voice log…")
                    else -> {
                        if (selecting) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                JournalBackButton { selection = emptyMap() }
                                Text("${selectedIds.size} selected", Modifier.weight(1f))
                                if (showTrash)
                                    TextButton(
                                        onClick = {
                                            scope.launch {
                                                try {
                                                    val ids =
                                                        withContext(Dispatchers.IO) {
                                                            history.feed.trashIds()
                                                        }
                                                    if (showTrash && selection.isNotEmpty())
                                                        selection = ids.associateWith { false }
                                                } catch (error: CancellationException) {
                                                    throw error
                                                } catch (_: Exception) {
                                                    snackbar.showSnackbar(
                                                        "Couldn’t select all trashed logs."
                                                    )
                                                }
                                            }
                                        }
                                    ) {
                                        Text("Select all")
                                    }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                Button(
                                    onClick = {
                                        val targets = selectedIds
                                        selection = emptyMap()
                                        if (showTrash) onDeletePermanently(targets)
                                        else onMoveToTrash(targets)
                                    }
                                ) {
                                    Text(if (showTrash) "Delete permanently" else "Move to Trash")
                                }
                                if (noteSharing != null && !showTrash && selectedNotes.isNotEmpty())
                                    TextButton(
                                        onClick = {
                                            if (selectedNotes.size <= MAX_SHARED_NOTES_PER_BATCH)
                                                shareIds = selectedNotes
                                            else
                                                scope.launch {
                                                    snackbar.showSnackbar(
                                                        "Select up to $MAX_SHARED_NOTES_PER_BATCH notes to share."
                                                    )
                                                }
                                        }
                                    ) {
                                        Text("Share with agents")
                                    }
                            }
                        } else if (showTrash) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                JournalBackButton { showTrash = false }
                                Text("Trash", style = MaterialTheme.typography.titleLarge)
                            }
                            Text(
                                "Logs can be restored for 24 hours. Earlier backups may still contain deleted logs.",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        } else if (showSearch) {
                            val focus = remember { FocusRequester() }
                            LaunchedEffect(Unit) {
                                focus.requestFocus()
                                keyboard?.show()
                            }
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                JournalBackButton(onClick = ::closeSearch)
                                OutlinedTextField(
                                    query,
                                    { query = it },
                                    Modifier.weight(1f).focusRequester(focus),
                                    label = { Text("Search all notes or dates") },
                                    singleLine = true,
                                )
                            }
                        } else {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (onBackup != null || onFirstPhoneStaging != null) {
                                    IconButton(
                                        onClick = { scope.launch { drawer.open() } },
                                        modifier = Modifier.size(36.dp),
                                    ) {
                                        Icon(
                                            painterResource(R.drawable.ic_journal_menu),
                                            "Open journal menu",
                                        )
                                    }
                                }
                                for (choice in FeedRange.entries) {
                                    FilterChip(
                                        selected = range == choice,
                                        onClick = { range = choice },
                                        label = { Text(choice.label) },
                                        modifier =
                                            if (choice == FeedRange.TODAY)
                                                Modifier.semantics {
                                                    customActions =
                                                        listOf(
                                                            CustomAccessibilityAction("Open menu") {
                                                                scope.launch { drawer.open() }
                                                                true
                                                            }
                                                        )
                                                }
                                            else Modifier,
                                    )
                                }
                            }
                        }
                        val bounds =
                            calendarBounds(if (showTrash || showSearch) FeedRange.ALL else range)
                        key(bounds, showTrash, showSearch, query, feedVersion) {
                            PagedJournal(
                                history.feed,
                                bounds,
                                showTrash,
                                if (showSearch && !showTrash) query else "",
                                previewOrPlayback,
                                selectedIds,
                                !showTrash && !showSearch && !selecting,
                                onPlay,
                                waveformFile,
                                waveforms,
                                playback::seek,
                                onEditNote,
                                onOpenVoice,
                                onRestore,
                                ::toggleSelection,
                                onBackup,
                                "Restore from Google Drive",
                            )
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
private fun calendarBounds(range: FeedRange): LongRange? {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    if (range == FeedRange.ALL) return null
    val zone = ZoneId.systemDefault()
    val calendar by
        produceState(LocalDate.now(zone) to zone, lifecycle) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    val zone = ZoneId.systemDefault()
                    val today = LocalDate.now(zone)
                    value = today to zone
                    val midnight = today.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
                    delay((midnight - System.currentTimeMillis()).coerceIn(1L, 60_000L))
                }
            }
        }
    return range.bounds(calendar.first, calendar.second)
}

@Composable
private fun PagedJournal(
    feed: JournalFeed,
    bounds: LongRange?,
    showTrash: Boolean,
    query: String,
    playing: PlaybackStatus?,
    selected: Set<String>,
    floatingButtons: Boolean,
    onPlay: (String) -> Unit,
    waveformFile: (String) -> File,
    waveforms: VoiceWaveforms,
    onSeek: (Long) -> Unit,
    onEdit: (String) -> Unit,
    onOpenVoice: (VoiceLog) -> Unit,
    onRestore: (String) -> Unit,
    onSelect: (FeedRow) -> Unit,
    onBackup: (() -> Unit)?,
    restoreLabel: String,
) {
    val entries = remember { mutableStateListOf<FeedRow>() }
    var request by remember { mutableStateOf<FeedPosition?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    var next by remember { mutableStateOf<FeedPosition?>(null) }
    var complete by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var offerRestore by remember { mutableStateOf(false) }
    LaunchedEffect(request, retry) {
        failed = false
        try {
            if (request == null && query.isNotBlank()) delay(180)
            val page = feed.page(bounds, showTrash, query, request)
            if (!showTrash && query.isBlank() && entries.isEmpty() && page.rows.isEmpty()) {
                offerRestore = withContext(Dispatchers.IO) { feed.isEmpty() }
            }
            entries.addAll(page.rows)
            next = page.next
            complete = page.next == null
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            failed = true
        }
    }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(showTrash, entries.size) {
        if (showTrash) {
            while (true) {
                now = System.currentTimeMillis()
                val expires =
                    entries
                        .asSequence()
                        .mapNotNull { it.trashedAt }
                        .map { it + VoiceHistory.TRASH_WINDOW_MILLIS }
                        .filter { it > now }
                        .minOrNull() ?: break
                delay(expires - now)
            }
        }
    }
    if (failed) TextButton(onClick = { retry++ }) { Text("Couldn’t load logs. Retry") }
    if (entries.isEmpty()) {
        if (complete) {
            Text(
                when {
                    showTrash -> "No logs in Trash."
                    query.isNotBlank() -> "No matching logs."
                    bounds != null -> "No logs in this date range."
                    else -> "No logs yet."
                },
                Modifier.padding(top = 12.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (offerRestore && onBackup != null)
                TextButton(onClick = onBackup) { Text(restoreLabel) }
        } else if (!failed) {
            CircularProgressIndicator(Modifier.padding(12.dp))
        }
        return
    }
    val listState = rememberLazyListState()
    val canPrewarm = !showTrash && selected.isEmpty() && playing == null
    LaunchedEffect(listState, canPrewarm) {
        if (canPrewarm) {
            snapshotFlow {
                    listState.layoutInfo.visibleItemsInfo.mapNotNull {
                        entries.getOrNull(it.index)?.voice
                    }
                }
                .collectLatest { visible ->
                    for (log in visible) waveforms.load(waveformFile(log.id), log.durationMillis)
                }
        }
    }
    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(top = 4.dp, bottom = if (floatingButtons) 88.dp else 8.dp),
        state = listState,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(entries, key = { it.id }) { entry ->
            val selecting = selected.isNotEmpty()
            val voice = entry.voice
            val preview =
                playing?.takeIf { !selecting && !showTrash && it.id == entry.id && voice != null }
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
                        onLongClick = { onSelect(entry) },
                        onClick = {
                            if (selecting || showTrash) onSelect(entry)
                            else if (voice == null) onEdit(entry.id) else onOpenVoice(voice)
                        },
                    )
            ) {
                Row(
                    Modifier.fillMaxWidth()
                        .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (selecting) Checkbox(checked = entry.id in selected, onCheckedChange = null)
                    Column(Modifier.weight(1f)) {
                        Text(label, style = MaterialTheme.typography.labelLarge)
                        if (voice?.interrupted == true) {
                            Text("Interrupted", style = MaterialTheme.typography.bodySmall)
                        }
                        if (voice == null) {
                            val started =
                                Instant.ofEpochMilli(entry.startedAt).atZone(ZoneId.of(entry.zone))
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
                        !selecting &&
                            showTrash &&
                            (entry.trashedAt ?: 0L) > VoiceHistory.trashCutoff(now)
                    ) {
                        TextButton(onClick = { onRestore(entry.id) }) { Text("Restore") }
                    } else if (!selecting && !showTrash && voice != null) {
                        val duration =
                            preview?.durationMillis?.takeIf { it > 0 } ?: voice.durationMillis
                        FilledTonalButton(onClick = { onPlay(entry.id) }) {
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
                    val duration = preview.durationMillis.takeIf { it > 0 } ?: voice.durationMillis
                    Column(
                        Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 8.dp)
                    ) {
                        SavedRecordingWaveform(
                            waveforms,
                            waveformFile(entry.id),
                            voice.durationMillis,
                            preview.positionMillis,
                            duration,
                            onSeek,
                            height = 58.dp,
                            timelineDescription = "Quick playback timeline",
                        )
                    }
                }
            }
        }
        if (next != null && !failed)
            item {
                LaunchedEffect(next) { request = next }
                CircularProgressIndicator(Modifier.padding(12.dp))
            }
    }
}

internal fun durationLabel(durationMillis: Long): String {
    val seconds = durationMillis / 1_000
    return String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
}
