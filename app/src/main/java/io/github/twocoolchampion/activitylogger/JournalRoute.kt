package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

@Composable
internal fun JournalRoute(
    app: ActivityLoggerApplication,
    playback: VoicePlayback,
    journalUndo: StateFlow<JournalUndo?>,
    notice: StateFlow<ScreenNotice?>,
    onNotice: (ScreenNotice?) -> Unit,
    preferNoteWidget: Boolean,
    onNewNote: (String?) -> Unit,
    onEditNote: (String) -> Unit,
    onFinishNote: () -> Unit,
    onMoveToTrash: (Set<String>) -> Unit,
    onJournalUndo: (JournalUndo) -> Unit,
    onRecord: () -> Unit,
    onSettings: () -> Unit,
    onFirstPhoneStaging: (() -> Unit)?,
    onAppearance: () -> Unit,
    onHistorySettings: () -> Unit,
    extras: @Composable (() -> Unit)?,
) {
    val history = app.voiceHistory
    val waveforms = app.waveforms
    val status by RecordingService.status.collectAsStateWithLifecycle()
    val preferRecording = !preferNoteWidget && status.isCapturing()
    val currentNotice by notice.collectAsStateWithLifecycle()
    val playing by playback.status.collectAsStateWithLifecycle()
    val feedVersion by history.feedVersion.collectAsStateWithLifecycle()
    var detailId by rememberSaveable { mutableStateOf<String?>(null) }
    var showBackup by rememberSaveable { mutableStateOf(false) }
    val loadedDetail by
        produceState<VoiceLog?>(null, detailId, feedVersion) {
            value = detailId?.let { id -> withContext(Dispatchers.IO) { history.feed.voice(id) } }
        }
    val detailLog = loadedDetail?.takeIf { it.id == detailId }
    val journalUi = rememberSaveableStateHolder()
    if (detailLog != null && !preferRecording) {
        fun closePlayer() {
            playback.resetOptions()
            detailId = null
        }
        BackHandler(onBack = ::closePlayer)
        val file = history.audioFile(detailLog.id)
        LaunchedEffect(detailLog.id) { playback.open(detailLog.id, file) }
        DetailedVoicePlayer(
            detailLog,
            file,
            waveforms,
            playback,
            playing,
            currentNotice,
            onToggle = { playback.toggle(detailLog.id, file) },
            onBack = ::closePlayer,
        )
        return
    }
    LaunchedEffect(status) {
        val activePreview = playback.status.value?.id?.startsWith("preview:") == true
        if (status !is RecordingStatus.Paused && activePreview) playback.stop()
    }
    if (showBackup && !preferRecording) {
        BackHandler { showBackup = false }
        BackupRoute(onBack = { showBackup = false })
        return
    }
    journalUi.SaveableStateProvider("journal") {
        JournalContent(
            app,
            playback,
            notice,
            onNotice,
            status,
            playing,
            preferRecording,
            journalUndo.collectAsStateWithLifecycle().value,
            feedVersion,
            onNewNote,
            onEditNote,
            onFinishNote,
            onMoveToTrash,
            onJournalUndo,
            onRecord,
            onSettings,
            onFirstPhoneStaging,
            onAppearance,
            onHistorySettings,
            onBackup = { showBackup = true },
            onOpenVoice = { id ->
                onNotice(null)
                detailId = id
            },
            extras,
        )
    }
}

@Composable
private fun JournalContent(
    app: ActivityLoggerApplication,
    playback: VoicePlayback,
    notice: StateFlow<ScreenNotice?>,
    onNotice: (ScreenNotice?) -> Unit,
    status: RecordingStatus,
    playing: PlaybackStatus?,
    preferRecording: Boolean,
    journalUndo: JournalUndo?,
    feedVersion: Long,
    onNewNote: (String?) -> Unit,
    onEditNote: (String) -> Unit,
    onFinishNote: () -> Unit,
    onMoveToTrash: (Set<String>) -> Unit,
    onJournalUndo: (JournalUndo) -> Unit,
    onRecord: () -> Unit,
    onSettings: () -> Unit,
    onFirstPhoneStaging: (() -> Unit)?,
    onAppearance: () -> Unit,
    onHistorySettings: () -> Unit,
    onBackup: () -> Unit,
    onOpenVoice: (String) -> Unit,
    extras: @Composable (() -> Unit)?,
) {
    val context = LocalContext.current
    val history = app.voiceHistory
    val waveforms = app.waveforms
    val noteSharing = app.noteSharing
    val noteSession = app.noteEditorSession
    val editor =
        noteSession.editor.collectAsStateWithLifecycle().value.takeUnless { preferRecording }
    val savingNote by noteSession.saving.collectAsStateWithLifecycle()
    val sessionNotice by noteSession.notice.collectAsStateWithLifecycle()
    val activityNotice by notice.collectAsStateWithLifecycle()
    val saved by VoiceUndo.recentSave.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    var showTrash by rememberSaveable { mutableStateOf(false) }
    var showSearch by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var range by rememberSaveable { mutableStateOf(FeedRange.TODAY) }
    var selection by remember(feedVersion) { mutableStateOf(JournalSelection()) }
    var shareIds by remember { mutableStateOf<Set<String>?>(null) }
    var showSharedNotes by remember { mutableStateOf(false) }
    var discardId by rememberSaveable { mutableStateOf<String?>(null) }
    val keyboard = LocalSoftwareKeyboardController.current
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val recordingId =
        when (status) {
            is RecordingStatus.Starting -> status.id
            is RecordingStatus.Recording -> status.id
            is RecordingStatus.Paused -> status.id
            else -> null
        }
    val journalVisible = editor == null && !status.isCapturing()
    val selecting = journalVisible && selection.ids.isNotEmpty()
    val filters = JournalFilters(range, showSearch, query, showTrash)

    val actionScope = LocalLifecycleOwner.current.lifecycleScope
    fun runHistoryAction(errorMessage: String, action: () -> Unit) {
        actionScope.launch {
            try {
                withContext(Dispatchers.IO) { action() }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                onNotice(ScreenNotice(errorMessage))
            }
        }
    }
    val recentVoice =
        saved?.takeIf { journalUndo == null || it.savedAtElapsed >= journalUndo.startedAtMillis }
    val recentJournal = journalUndo?.takeIf { recentVoice == null }
    val undoJournal by rememberUpdatedState(onJournalUndo)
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
                if (result == SnackbarResult.ActionPerformed) undoJournal(recentJournal)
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
        if (result == SnackbarResult.ActionPerformed) {
            if (playback.status.value?.id == saved.id) playback.stop()
            runHistoryAction("Couldn’t move this voice log to Trash.") {
                VoiceUndo.consume(context, saved.id, VoiceUndo.deadline(saved))
            }
        }
    }
    LaunchedEffect(journalVisible) { if (!journalVisible && !drawer.isClosed) drawer.close() }

    fun closeSearch() {
        keyboard?.hide()
        showSearch = false
        query = ""
    }

    BackHandler(enabled = showTrash && journalVisible && !selecting) { showTrash = false }
    BackHandler(enabled = editor != null) { if (!savingNote) onFinishNote() }
    BackHandler(
        enabled = showSearch && journalVisible && !showTrash && !selecting,
        onBack = ::closeSearch,
    )
    BackHandler(enabled = selecting) { selection = JournalSelection() }
    BackHandler(enabled = editor == null && recordingId != null) { discardId = recordingId }
    BackHandler(enabled = drawer.isOpen) { scope.launch { drawer.close() } }

    shareIds?.let { ids ->
        ShareNotesDialog(
            ids,
            history,
            noteSharing,
            onDismiss = { shareIds = null },
            onShared = { count ->
                shareIds = null
                selection = JournalSelection()
                scope.launch {
                    snackbar.showSnackbar(if (count == 1) "Note shared" else "$count notes shared")
                }
            },
        )
    }
    if (showSharedNotes) SharedNotesDialog(noteSharing, onDismiss = { showSharedNotes = false })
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
                fun navigate(action: () -> Unit) {
                    scope.launch {
                        drawer.close()
                        action()
                    }
                }
                TextButton(onClick = { navigate(onBackup) }) { Text("Backup and restore") }
                TextButton(onClick = { navigate { showSharedNotes = true } }) {
                    Text("Shared notes")
                }
                TextButton(onClick = { navigate(onAppearance) }) { Text("Appearance and previews") }
                TextButton(onClick = { navigate { showTrash = true } }) { Text("Trash") }
                TextButton(onClick = { navigate(onHistorySettings) }) { Text("Note history") }
                if (onFirstPhoneStaging != null) {
                    TextButton(onClick = { navigate(onFirstPhoneStaging) }) { Text("Cloud sync") }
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
                        FloatingActionButton(onClick = onRecord, shape = CircleShape) {
                            Icon(painterResource(R.drawable.ic_microphone), "Add voice note")
                        }
                    }
                }
            },
        ) { insets ->
            val content = Modifier.fillMaxSize().padding(insets).consumeWindowInsets(insets)
            if (editor != null) {
                Column(content.imePadding()) {
                    NoteEditorPanel(
                        editor,
                        savingNote,
                        sessionNotice ?: activityNotice,
                        noteSession::change,
                        onFinishNote,
                        noteSession::loadHistory,
                    )
                }
            } else {
                Box(content) {
                    val pageKey = journalPageKey(filters, feedVersion)
                    val pages =
                        remember(pageKey, history, journalVisible) {
                            JournalPages(
                                pageKey,
                                read = { key, after ->
                                    history.feed.page(key.bounds, key.trash, key.query, after)
                                },
                                isEmpty = { withContext(Dispatchers.IO) { history.feed.isEmpty() } },
                            )
                        }
                    var requestedAfter by remember(pages) { mutableStateOf<FeedPosition?>(null) }
                    var retry by remember(pages) { mutableIntStateOf(0) }
                    var visibleVoices by remember(pages) { mutableStateOf(emptyList<VoiceLog>()) }
                    LaunchedEffect(pages, journalVisible, requestedAfter, retry) {
                        if (journalVisible) pages.loadNext()
                    }
                    val rows = pages.state.rows
                    val waveform =
                        journalWaveform(
                            pages,
                            visibleVoices,
                            history,
                            waveforms,
                            playing,
                            journalVisible && !showTrash && !selecting,
                        )
                    val trashCutoff = trashCutoff(showTrash, rows)
                    val levels by RecordingService.amplitudes.collectAsStateWithLifecycle()
                    VoiceScreen(
                        VoiceScreenState(
                            recording = status,
                            recordingElapsed = recordingElapsed(status),
                            recordingLevels = levels,
                            playing = playing,
                            waveform = waveform,
                            notice = sessionNotice ?: activityNotice,
                            filters = filters,
                            pageKey = pageKey,
                            page = pages.state,
                            selection = selection,
                            trashCutoff = trashCutoff,
                            discardId = discardId?.takeIf { it == recordingId },
                        )
                    ) { event ->
                        when (event) {
                            VoiceScreenEvent.OpenMenu -> scope.launch { drawer.open() }
                            VoiceScreenEvent.OpenSettings -> onSettings()
                            VoiceScreenEvent.CloseSearch -> closeSearch()
                            is VoiceScreenEvent.Search -> query = event.query
                            is VoiceScreenEvent.SetRange -> range = event.range
                            VoiceScreenEvent.CloseTrash -> showTrash = false
                            VoiceScreenEvent.ClearSelection -> selection = JournalSelection()
                            is VoiceScreenEvent.ToggleSelection -> {
                                keyboard?.hide()
                                selection = selection.toggle(event.row)
                            }
                            VoiceScreenEvent.SelectAllTrash -> {
                                val selected = selection
                                scope.launch {
                                    try {
                                        val ids =
                                            withContext(Dispatchers.IO) { history.feed.trashIds() }
                                        if (
                                            showTrash &&
                                                selection === selected &&
                                                history.feedVersion.value == feedVersion
                                        ) {
                                            selection = JournalSelection(ids)
                                        }
                                    } catch (cancelled: CancellationException) {
                                        throw cancelled
                                    } catch (_: Exception) {
                                        snackbar.showSnackbar("Couldn’t select all trashed logs.")
                                    }
                                }
                            }
                            VoiceScreenEvent.DeleteSelection -> {
                                val targets = selection.ids
                                selection = JournalSelection()
                                if (showTrash) {
                                    if (playback.status.value?.id in targets) playback.stop()
                                    runHistoryAction(
                                        "Couldn’t permanently delete the selected logs."
                                    ) {
                                        history.deletePermanently(targets)
                                    }
                                } else onMoveToTrash(targets)
                            }
                            VoiceScreenEvent.ShareSelection -> {
                                if (selection.noteIds.size <= MAX_SHARED_NOTES_PER_BATCH)
                                    shareIds = selection.noteIds
                                else
                                    scope.launch {
                                        snackbar.showSnackbar(
                                            "Select up to $MAX_SHARED_NOTES_PER_BATCH notes to share."
                                        )
                                    }
                            }
                            is VoiceScreenEvent.OpenRow ->
                                if (event.row.voice == null) onEditNote(event.row.id)
                                else onOpenVoice(event.row.id)
                            is VoiceScreenEvent.Restore ->
                                runHistoryAction("Couldn’t restore this voice log.") {
                                    history.restore(event.id, System.currentTimeMillis())
                                }
                            is VoiceScreenEvent.Play -> {
                                onNotice(null)
                                playback.resetOptions()
                                playback.toggle(event.id, history.audioFile(event.id))
                            }
                            is VoiceScreenEvent.Seek -> playback.seek(event.position)
                            is VoiceScreenEvent.StopRecording -> {
                                playback.stop()
                                context.startService(RecordingService.stopIntent(context, event.id))
                            }
                            is VoiceScreenEvent.PauseRecording -> {
                                playback.stop()
                                context.startService(
                                    RecordingService.pauseIntent(context, event.id, event.resume)
                                )
                            }
                            is VoiceScreenEvent.PreviewRecording ->
                                playback.toggle("preview:${event.id}", history.audioFile(event.id))
                            is VoiceScreenEvent.SeekRecording -> {
                                val id = "preview:${event.id}"
                                if (playback.status.value?.id == id) playback.seek(event.position)
                                else
                                    playback.open(
                                        id,
                                        history.audioFile(event.id),
                                        positionMillis = event.position,
                                    )
                            }
                            is VoiceScreenEvent.ReviewDiscard -> discardId = event.id
                            VoiceScreenEvent.CancelDiscard -> discardId = null
                            is VoiceScreenEvent.Discard -> {
                                discardId = null
                                playback.stop()
                                context.startService(
                                    RecordingService.cancelIntent(context, event.id)
                                )
                            }
                            VoiceScreenEvent.RetryPage -> retry++
                            is VoiceScreenEvent.Viewport -> {
                                visibleVoices = event.voices
                                if (event.atEnd && !pages.state.failed) {
                                    pages.state.next?.let { requestedAfter = it }
                                }
                            }
                            VoiceScreenEvent.OpenBackup -> onBackup()
                        }
                    }
                }
            }
        }
    }
}

private fun RecordingStatus.isCapturing(): Boolean =
    this is RecordingStatus.Starting ||
        this is RecordingStatus.Recording ||
        this is RecordingStatus.Paused ||
        this == RecordingStatus.Saving

@Composable
private fun recordingElapsed(status: RecordingStatus): Long {
    val running = status as? RecordingStatus.Recording
    val initial =
        (status as? RecordingStatus.Paused)?.elapsedMillis ?: running?.previousMillis ?: 0L
    return key(status) {
        produceState(initial, running) {
                if (running != null) {
                    while (true) {
                        value =
                            running.previousMillis +
                                (SystemClock.elapsedRealtime() - running.startedAtElapsed)
                                    .coerceAtLeast(0)
                        delay(200)
                    }
                }
            }
            .value
    }
}

@Composable
private fun journalPageKey(filters: JournalFilters, version: Long): JournalPageKey {
    if (filters.trash || filters.showSearch || filters.range == FeedRange.ALL) {
        return filters.pageKey(Instant.EPOCH, ZoneId.systemDefault(), version)
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val day by
        produceState(
            initialValue =
                ZoneId.systemDefault().let { zone ->
                    Instant.now().atZone(zone).toLocalDate() to zone
                },
            key1 = lifecycle,
        ) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    val now = Instant.now()
                    val zone = ZoneId.systemDefault()
                    value = now.atZone(zone).toLocalDate() to zone
                    val midnight =
                        now.atZone(zone).toLocalDate().plusDays(1).atStartOfDay(zone).toInstant()
                    delay((midnight.toEpochMilli() - now.toEpochMilli()).coerceIn(1L, 60_000L))
                }
            }
        }
    return filters.pageKey(day.first.atStartOfDay(day.second).toInstant(), day.second, version)
}

@Composable
private fun trashCutoff(showTrash: Boolean, rows: List<FeedRow>): Long {
    return produceState(VoiceHistory.trashCutoff(System.currentTimeMillis()), showTrash, rows) {
            while (showTrash) {
                val now = System.currentTimeMillis()
                value = VoiceHistory.trashCutoff(now)
                val next =
                    rows
                        .mapNotNull { it.trashedAt }
                        .map { it + VoiceHistory.TRASH_WINDOW_MILLIS }
                        .filter { it > now }
                        .minOrNull() ?: break
                delay(next - now)
            }
        }
        .value
}

@Composable
private fun journalWaveform(
    pages: JournalPages,
    visible: List<VoiceLog>,
    history: VoiceHistory,
    waveforms: VoiceWaveforms,
    playing: PlaybackStatus?,
    enabled: Boolean,
): List<Float> {
    val active = visible.firstOrNull { it.id == playing?.id }
    LaunchedEffect(pages, visible, enabled, playing?.id) {
        if (enabled && playing == null) {
            for (log in visible) waveforms.load(history.audioFile(log.id), log.durationMillis)
        }
    }
    if (!enabled || active == null) return emptyList()
    return key(active) {
        val file = history.audioFile(active.id)
        produceState(waveforms.cached(file).orEmpty(), waveforms, file, active.durationMillis) {
                value = waveforms.load(file, active.durationMillis)
            }
            .value
    }
}
