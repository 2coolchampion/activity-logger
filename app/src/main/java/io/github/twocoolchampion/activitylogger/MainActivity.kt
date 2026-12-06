package io.github.twocoolchampion.activitylogger

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.luminance
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

open class MainActivity : ComponentActivity() {
    protected open val recordFromWidget: Boolean = false
    protected open val noteFromWidget: Boolean = false
    internal open val migrationFixture: MigrationFixtureJournal? = null
    internal open val replacementFixture: ReplacementEnrollmentModel? = null

    private lateinit var history: VoiceHistory
    private lateinit var playback: VoicePlayback
    private lateinit var noteAutosave: NoteAutosave
    private lateinit var noteSession: NoteEditorSession
    private val journalUndo = MutableStateFlow<JournalUndo?>(null)
    private var pendingStart = false
    private var requestingPermissions = false
    private val notice = MutableStateFlow<ScreenNotice?>(null)

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        requestingPermissions = false
        if (result.isNotEmpty() && result.values.all { it }) {
            pendingStart = true
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) startWhenVisible()
        } else {
            val message = if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
                "Allow microphone access to record a voice log."
            } else {
                "Allow notifications so Stop & Save is available while recording in the background."
            }
            notice.value = ScreenNotice(message, offerSettings = true)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val fixture = migrationFixture
        val replacement = replacementFixture
        val ordinaryJournal = fixture == null && replacement == null
        if (ordinaryJournal && !recordFromWidget && !noteFromWidget) {
            registerCaptureShortcuts(this, WidgetRecordingActivity::class.java, WidgetNoteActivity::class.java)
        }
        pendingStart = savedInstanceState?.getBoolean(PENDING_START) ?: recordFromWidget
        requestingPermissions = savedInstanceState?.getBoolean(REQUESTING_PERMISSIONS) ?: false
        playback = VoicePlayback(this) { notice.value = ScreenNotice(it) }
        val journalApp = application as ActivityLoggerApplication
        history = replacement?.history ?: fixture?.history ?: journalApp.voiceHistory
        noteAutosave = replacement?.autosave ?: fixture?.autosave ?: journalApp.noteAutosave
        noteSession = replacement?.editorSession ?: fixture?.editorSession ?: journalApp.noteEditorSession
        val waveforms = replacement?.waveforms ?: fixture?.waveforms ?: journalApp.waveforms
        if (ordinaryJournal && noteSession.editor.value == null) {
            val previousId = savedInstanceState?.getString(OPEN_NOTE)
            if (previousId != null || (savedInstanceState == null && noteFromWidget)) {
                openNote(existingId = previousId)
            }
        }

        val preferences = if (ordinaryJournal) getSharedPreferences("journal-appearance", MODE_PRIVATE) else null
        setContent {
            var appearance by rememberSaveable {
                mutableStateOf(JournalAppearance.entries.firstOrNull {
                    it.name == preferences?.getString("theme", null)
                } ?: JournalAppearance.SYSTEM)
            }
            var showStarters by rememberSaveable { mutableStateOf(preferences?.getBoolean("starters", true) == true) }
            var showHistorySettings by rememberSaveable { mutableStateOf(false) }
            var showAppearance by rememberSaveable { mutableStateOf(false) }
            var chooseFixture by rememberSaveable { mutableStateOf(false) }
            JournalTheme(appearance) {
                val lightChrome = MaterialTheme.colorScheme.surface.luminance() > 0.5f
                SideEffect {
                    WindowCompat.getInsetsController(window, window.decorView).apply {
                        isAppearanceLightStatusBars = lightChrome
                        isAppearanceLightNavigationBars = lightChrome
                    }
                }
                if (replacement != null) {
                    if (replacement.enrolled == null) {
                        ReplacementEnrollmentPanel(replacement, ::finish)
                        return@JournalTheme
                    }
                    LaunchedEffect(replacement, replacement.enrolled) {
                        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { replacement.synchronize() }
                    }
                }
                if (fixture != null) {
                    val prepared by produceState<Result<Unit>?>(null, fixture) {
                        value = try {
                            Result.success(withContext(Dispatchers.IO) { fixture.prepare() })
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: Exception) {
                            Log.w("MigrationFixture", "Could not prepare fixture", failure)
                            Result.failure(failure)
                        }
                    }
                    if (prepared?.isSuccess != true) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text(if (prepared == null) "Preparing fixture journal…" else "Could not prepare the fixture journal.")
                        }
                        return@JournalTheme
                    }
                }
                if (fixture?.recovery == true && !fixture.enrolled) {
                    FixtureRecoveryJoin(fixture, onBack = ::finish)
                    return@JournalTheme
                }
                if (chooseFixture) {
                    AlertDialog(
                        onDismissRequest = { chooseFixture = false },
                        title = { Text("Local migration preview") },
                        text = {
                            Column {
                                Text("Open a disposable journal with synthetic entries or restore a fixture backup offline.")
                                TextButton(onClick = {
                                    chooseFixture = false
                                    startActivity(FixtureMigrationActivity.stagingIntent(this@MainActivity))
                                }) { Text("Open staged upload journal") }
                                TextButton(onClick = {
                                    chooseFixture = false
                                    startActivity(FixtureMigrationActivity.recoveryIntent(this@MainActivity))
                                }) { Text("Open enrolled recovery journal") }
                            }
                        },
                        confirmButton = {
                            TextButton(onClick = {
                                chooseFixture = false
                                startActivity(FixtureMigrationActivity.intent(this@MainActivity, seeded = true))
                            }) { Text("Open seeded journal") }
                        },
                        dismissButton = {
                            TextButton(onClick = {
                                chooseFixture = false
                                startActivity(FixtureMigrationActivity.intent(this@MainActivity, seeded = false))
                            }) { Text("Open empty journal") }
                        },
                    )
                }
                if (showHistorySettings) {
                    AlertDialog(
                        onDismissRequest = { showHistorySettings = false },
                        title = { Text("Note history") },
                        text = { NoteHistorySettings() },
                        confirmButton = { TextButton(onClick = { showHistorySettings = false }) { Text("Close") } },
                    )
                }
                if (showAppearance) {
                    AlertDialog(
                        onDismissRequest = { showAppearance = false },
                        title = { Text("Appearance and previews") },
                        text = {
                            Column {
                                for (choice in JournalAppearance.entries) {
                                    Row(
                                        Modifier.fillMaxWidth().selectable(
                                            selected = appearance == choice,
                                            role = Role.RadioButton,
                                            onClick = {
                                                appearance = choice
                                                preferences?.edit()?.putString("theme", choice.name)?.apply()
                                            },
                                        ).padding(vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(choice.title, Modifier.weight(1f))
                                        RadioButton(selected = appearance == choice, onClick = null)
                                    }
                                }
                                Row(
                                    Modifier.fillMaxWidth().toggleable(
                                        value = showStarters,
                                        role = Role.Switch,
                                        onValueChange = { enabled ->
                                            showStarters = enabled
                                        preferences?.edit()?.putBoolean("starters", enabled)?.apply()
                                        },
                                    ).padding(vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("Note starters", Modifier.weight(1f))
                                    Switch(checked = showStarters, onCheckedChange = null)
                                }
                            }
                        },
                        confirmButton = { TextButton(onClick = { showAppearance = false }) { Text("Done") } },
                    )
                }
                val status = if (ordinaryJournal) RecordingService.status.collectAsStateWithLifecycle().value
                    else RecordingStatus.Idle
                val preferRecording = !noteFromWidget && (status is RecordingStatus.Starting ||
                    status is RecordingStatus.Recording || status is RecordingStatus.Paused || status == RecordingStatus.Saving)
                var detailId by rememberSaveable { mutableStateOf<String?>(null) }
                val feedVersion = history.feedVersion.collectAsStateWithLifecycle().value
                if (ordinaryJournal && CloudSync.autoSyncEnabled) {
                    LaunchedEffect(feedVersion) {
                        withContext(Dispatchers.IO) { CloudSync.enqueueIfNeeded(applicationContext, history) }
                    }
                }
                val loadedDetail by produceState<VoiceLog?>(null, detailId, feedVersion) {
                    val id = detailId
                    value = if (id == null) null else withContext(Dispatchers.IO) {
                        history.feed.voice(id)?.takeIf { it.trashedAtMillis == null }
                    }
                }
                val journalUi = rememberSaveableStateHolder()
                val detailLog = loadedDetail?.takeIf { it.id == detailId }
                if (detailLog != null && !preferRecording) {
                    fun closePlayer() {
                        playback.resetOptions()
                        detailId = null
                    }
                    BackHandler(onBack = ::closePlayer)
                    LaunchedEffect(detailLog.id) { playback.open(detailLog.id, history.audioFile(detailLog.id)) }
                    DetailedVoicePlayer(
                        detailLog, history.audioFile(detailLog.id), waveforms,
                        playback, playback.status.collectAsStateWithLifecycle().value,
                        notice.collectAsStateWithLifecycle().value,
                        onToggle = { playback.toggle(detailLog.id, history.audioFile(detailLog.id)) },
                        onBack = ::closePlayer,
                    )
                    return@JournalTheme
                }
                LaunchedEffect(status) {
                    val activePreview = playback.status.value?.id?.startsWith("preview:") == true
                    if (status !is RecordingStatus.Paused && activePreview) playback.stop()
                }
                var showBackup by rememberSaveable { mutableStateOf(false) }
                if (showBackup && !preferRecording) {
                    BackHandler { showBackup = false }
                    val replacementBackup = replacement?.backup
                    if (fixture == null && replacementBackup == null) BackupScreen(onBack = { showBackup = false })
                    else FixtureBackupScreen(
                        history = history,
                        loadGenerations = replacementBackup?.let { it::generations } ?: checkNotNull(fixture)::generations,
                        inspectRecovery = replacementBackup?.let { it::inspect }
                            ?: fixture?.takeIf { it.recovery }?.let { it::inspectRecovery },
                        restore = fixture?.let { it::restore },
                        backUp = replacementBackup?.let { it::backUp },
                        onBack = {
                            playback.stop()
                            showBackup = false
                        },
                        onCopy = { text ->
                            showBackup = false
                            openNote(seed = text, recovered = true)
                        },
                        playingPath = playback.status.collectAsStateWithLifecycle().value?.takeIf { it.playing }?.id
                            ?.takeIf { it.startsWith("recovery:") }?.removePrefix("recovery:"),
                        stopPlayback = playback::stop,
                        onPlay = { file -> playback.toggle("recovery:${file.absolutePath}", file) },
                    )
                    return@JournalTheme
                }
                journalUi.SaveableStateProvider("journal") {
                    VoiceScreen(
                        status = status,
                        saved = if (ordinaryJournal) VoiceUndo.recentSave.collectAsStateWithLifecycle().value else null,
                        history = history,
                        noteSharing = if (ordinaryJournal) journalApp.noteSharing else null,
                        editor = noteSession.editor.collectAsStateWithLifecycle().value.takeUnless { preferRecording },
                        savingNote = noteSession.saving.collectAsStateWithLifecycle().value,
                        journalUndo = journalUndo.collectAsStateWithLifecycle().value,
                        onNewNote = { seed -> openNote(seed = seed) },
                        onEditNote = { id -> openNote(existingId = id) },
                        onNoteChange = ::changeNote,
                        onFinishNote = ::finishNote,
                        loadHistory = ::loadNoteHistory,
                        onMoveToTrash = ::deleteLogs,
                        onDeletePermanently = { ids ->
                            if (playback.status.value?.id in ids) playback.stop()
                            runHistoryAction("Couldn’t permanently delete the selected logs.") { history.deletePermanently(ids) }
                        },
                        onOpenVoice = { log ->
                            notice.value = null
                            detailId = log.id
                        },
                        onJournalUndo = ::undoJournalAction,
                        playback = playback,
                        waveformFile = history::audioFile,
                        waveforms = waveforms,
                        notice = notice.collectAsStateWithLifecycle().value,
                        onRecord = if (ordinaryJournal) ({
                            pendingStart = true
                            startWhenVisible()
                        }) else null,
                        onStop = { id ->
                            playback.stop()
                            startService(RecordingService.stopIntent(this, id))
                        },
                        onPause = { id, resume ->
                            playback.stop()
                            startService(RecordingService.pauseIntent(this, id, resume))
                        },
                        onPreview = { id -> playback.toggle("preview:$id", history.audioFile(id)) },
                        onPreviewSeek = { id, position ->
                            val previewId = "preview:$id"
                            if (playback.status.value?.id == previewId) playback.seek(position)
                            else playback.open(previewId, history.audioFile(id), positionMillis = position)
                        },
                        onDiscardRecording = { id ->
                            playback.stop()
                            startService(RecordingService.cancelIntent(this, id))
                        },
                        onPlay = { id ->
                            notice.value = null
                            playback.resetOptions()
                            playback.toggle(id, history.audioFile(id))
                        },
                        onUndo = { saved ->
                            if (playback.status.value?.id == saved.id) playback.stop()
                            runHistoryAction("Couldn’t move this voice log to Trash.") {
                                VoiceUndo.consume(this, saved.id, VoiceUndo.deadline(saved))
                            }
                        },
                        onRestore = { id ->
                            runHistoryAction("Couldn’t restore this voice log.") {
                                history.restore(id, System.currentTimeMillis())
                            }
                        },
                        onSettings = { openAppSettings() },
                        onBackup = { showBackup = true },
                        onFixtureSync = if (ordinaryJournal && BuildConfig.ENABLE_FIXTURE_SYNC && !recordFromWidget && !noteFromWidget) {
                            { startActivity(Intent(this@MainActivity, FixtureSyncActivity::class.java)) }
                        } else null,
                        onFixtureMigration = if (ordinaryJournal && BuildConfig.ENABLE_FIXTURE_MIGRATION &&
                            !recordFromWidget && !noteFromWidget) ({ chooseFixture = true }) else null,
                        onReplacementEnrollment = if (ordinaryJournal && BuildConfig.ENABLE_REPLACEMENT_ENROLLMENT &&
                            !recordFromWidget && !noteFromWidget) ({
                            startActivity(Intent(this@MainActivity, ReplacementEnrollmentActivity::class.java))
                        }) else null,
                        onFirstPhoneStaging = if (ordinaryJournal && BuildConfig.ENABLE_CLOUD_SYNC &&
                            !recordFromWidget && !noteFromWidget) ({
                            startActivity(Intent(this@MainActivity, FirstPhoneStagingActivity::class.java))
                        }) else null,
                        fixturePanel = when {
                            fixture?.recovery == true -> ({ Text(fixture.title, modifier = Modifier.padding(12.dp)) })
                            fixture != null -> ({ MigrationPreviewPanel(fixture) })
                            replacement != null -> ({ ReplacementJournalBanner(replacement) })
                            else -> null
                        },
                        onAppearance = if (ordinaryJournal) ({ showAppearance = true }) else null,
                        onHistorySettings = if (ordinaryJournal) ({ showHistorySettings = true }) else null,
                        extras = if (showStarters) ({ CaptureTools(onNote = { seed -> openNote(seed = seed) }) }) else null,
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (noteFromWidget && noteSession.editor.value == null) openNote()
        if (recordFromWidget) {
            pendingStart = true
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) startWhenVisible()
        }
    }

    override fun onPostResume() {
        super.onPostResume()
        startWhenVisible()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(PENDING_START, pendingStart)
        outState.putBoolean(REQUESTING_PERMISSIONS, requestingPermissions)
        outState.putString(OPEN_NOTE, noteSession.editor.value?.id)
    }

    override fun onStart() {
        super.onStart()
        if (migrationFixture == null && replacementFixture == null) {
            runHistoryAction("Couldn’t load your history. Existing logs were kept.") {
                history.open()
                CloudSync.enqueueIfNeeded(applicationContext, history)
            }
        }
    }

    override fun onStop() {
        playback.stop()
        super.onStop()
    }

    private fun startWhenVisible() {
        if (!pendingStart || requestingPermissions) return
        pendingStart = false
        when (RecordingService.status.value) {
            is RecordingStatus.Starting, is RecordingStatus.Recording, is RecordingStatus.Paused, RecordingStatus.Saving -> return
            else -> Unit
        }
        notice.value = null
        val missing = buildList {
            if (!hasPermission(Manifest.permission.RECORD_AUDIO)) add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33 && !hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (missing.isNotEmpty()) {
            requestingPermissions = true
            permissions.launch(missing.toTypedArray())
            return
        }
        RecordingService.ensureChannel(this)
        val notifications = getSystemService(NotificationManager::class.java)
        if (!notifications.areNotificationsEnabled() ||
            notifications.getNotificationChannel(RecordingService.CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE
        ) {
            notice.value = ScreenNotice("Enable recording notifications to use Stop & Save in the background.", true)
            return
        }
        playback.stop()
        try {
            ContextCompat.startForegroundService(this, RecordingService.startIntent(this))
        } catch (error: RuntimeException) {
            Log.w("VoiceRecording", "Could not launch microphone service", error)
            notice.value = ScreenNotice("Couldn’t start recording. Try again with the app open.")
        }
    }

    private fun openNote(existingId: String? = null, seed: String? = null, recovered: Boolean = false) {
        if (noteSession.opening || noteSession.editor.value != null) return
        notice.value = null
        playback.stop()
        noteSession.opening = true
        lifecycleScope.launch {
            try {
                val savedNote = existingId?.let { id ->
                    withContext(Dispatchers.IO) { history.getNote(id)?.takeIf { it.trashedAtMillis == null } }
                }
                if (savedNote == null && existingId != null) {
                    notice.value = ScreenNotice("This note is no longer available.")
                } else {
                    noteSession.lastWrite = null
                    noteSession.editor.value = savedNote?.let(NoteEditor::from) ?: NoteEditor.new(seed.orEmpty()).let {
                        if (recovered) it.copy(unsavedSeed = null) else it
                    }
                }
            } catch (error: Exception) {
                Log.w("NoteEditor", "Could not open note", error)
                notice.value = ScreenNotice("Couldn’t open the note.")
            } finally {
                noteSession.opening = false
            }
        }
    }

    private fun changeNote(text: String, formatJson: String, offset: Int?, removedCount: Int?) {
        val editor = noteSession.editor.value ?: return
        if (noteSession.saving.value) return
        if (text.toByteArray().size > MAX_NOTE_UTF8_BYTES) {
            notice.value = ScreenNotice("This note has reached its 512 KB size limit.")
            return
        }
        if (text == editor.text && formatJson == editor.formatJson) return
        notice.value = null
        val updated = editor.copy(
            text = text,
            formatJson = formatJson,
            editedAtMillis = if (text != editor.text) System.currentTimeMillis() else editor.editedAtMillis,
            editOffset = offset,
            editRemovedCount = removedCount,
        )
        noteSession.editor.value = updated
        val noticeTarget = notice
        val write = noteAutosave.submit(updated)
        noteSession.lastWrite = write
        write.invokeOnCompletion { error ->
            if (error != null) noticeTarget.value = ScreenNotice("Couldn’t autosave this edit. Try again before closing.")
        }
    }

    private suspend fun loadNoteHistory(id: String): List<NoteChange> {
        noteSession.lastWrite?.await()
        return withContext(Dispatchers.IO) { history.noteChanges(id) }
    }

    private fun finishNote() {
        val editor = noteSession.editor.value ?: return
        if (noteSession.saving.value) return
        noteSession.saving.value = true
        lifecycleScope.launch {
            try {
                val saved = noteAutosave.submit(editor, done = true).await()
                noteSession.editor.value = null
                notice.value = null
                if (saved && editor.draft) {
                    journalUndo.value = JournalUndo(setOf(editor.id), deleted = false, SystemClock.elapsedRealtime())
                }
            } catch (error: Exception) {
                Log.w("NoteEditor", "Could not finish note", error)
                notice.value = ScreenNotice("Couldn’t save this edit. Your note is still open.")
            } finally {
                noteSession.saving.value = false
            }
        }
    }

    private fun deleteLogs(ids: Set<String>) {
        if (playback.status.value?.id in ids) playback.stop()
        lifecycleScope.launch {
            try {
                val moved = withContext(Dispatchers.IO) { history.moveToTrash(ids, System.currentTimeMillis()) }
                if (moved.isNotEmpty()) {
                    journalUndo.value = JournalUndo(moved, deleted = true, SystemClock.elapsedRealtime())
                }
            } catch (error: Exception) {
                Log.w("VoiceHistory", "Could not move logs to Trash", error)
                notice.value = ScreenNotice("Couldn’t move the selected logs to Trash.")
            }
        }
    }

    private fun undoJournalAction(action: JournalUndo) {
        if (journalUndo.value != action || SystemClock.elapsedRealtime() >= action.deadline) return
        journalUndo.value = null
        runHistoryAction("Couldn’t undo the last action.") {
            if (action.deleted) history.restore(action.ids, System.currentTimeMillis())
            else history.moveToTrash(action.ids, System.currentTimeMillis())
        }
    }

    private fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun openAppSettings() {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(
            android.net.Uri.fromParts("package", packageName, null),
        ))
    }

    private fun runHistoryAction(message: String, action: () -> Unit) {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { runCatching(action) }.onFailure {
                Log.w("VoiceHistory", message, it)
                notice.value = ScreenNotice(message)
            }
        }
    }

    private companion object {
        const val OPEN_NOTE = "open-note-id"
        const val PENDING_START = "pending-recording"
        const val REQUESTING_PERMISSIONS = "requesting-recording-permissions"
    }
}

class WidgetRecordingActivity : MainActivity() {
    override val recordFromWidget = true
}

class WidgetNoteActivity : MainActivity() {
    override val noteFromWidget = true
}

internal class NoteEditorSession {
    val editor = MutableStateFlow<NoteEditor?>(null)
    val saving = MutableStateFlow(false)
    var lastWrite: Deferred<Boolean>? = null
    @Volatile var opening = false
}

internal data class JournalUndo(val ids: Set<String>, val deleted: Boolean, val startedAtMillis: Long) {
    val deadline: Long get() = startedAtMillis + 10_000
}

internal data class ScreenNotice(val message: String, val offerSettings: Boolean = false)
