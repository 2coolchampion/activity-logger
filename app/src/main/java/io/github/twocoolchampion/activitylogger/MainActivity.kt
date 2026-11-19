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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.luminance
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

open class MainActivity : ComponentActivity() {
    protected open val recordFromWidget: Boolean = false
    protected open val noteFromWidget: Boolean = false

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
        if (!recordFromWidget && !noteFromWidget) {
            registerCaptureShortcuts(this, WidgetRecordingActivity::class.java, WidgetNoteActivity::class.java)
        }
        pendingStart = savedInstanceState?.getBoolean(PENDING_START) ?: recordFromWidget
        requestingPermissions = savedInstanceState?.getBoolean(REQUESTING_PERMISSIONS) ?: false
        history = VoiceHistory.get(this)
        playback = VoicePlayback(this) { notice.value = ScreenNotice(it) }
        val journalApp = application as ActivityLoggerApplication
        noteAutosave = journalApp.noteAutosave
        noteSession = journalApp.noteEditorSession
        if (noteSession.editor.value == null) {
            val previousId = savedInstanceState?.getString(OPEN_NOTE)
            if (previousId != null || (savedInstanceState == null && noteFromWidget)) {
                openNote(existingId = previousId)
            }
        }

        val preferences = getSharedPreferences("journal-appearance", MODE_PRIVATE)
        setContent {
            var appearance by rememberSaveable {
                mutableStateOf(JournalAppearance.entries.firstOrNull {
                    it.name == preferences.getString("theme", null)
                } ?: JournalAppearance.SYSTEM)
            }
            var showStarters by rememberSaveable { mutableStateOf(preferences.getBoolean("starters", true)) }
            var showAppearance by rememberSaveable { mutableStateOf(false) }
            JournalTheme(appearance) {
                val lightChrome = MaterialTheme.colorScheme.surface.luminance() > 0.5f
                SideEffect {
                    WindowCompat.getInsetsController(window, window.decorView).apply {
                        isAppearanceLightStatusBars = lightChrome
                        isAppearanceLightNavigationBars = lightChrome
                    }
                }
                if (showAppearance) {
                    AlertDialog(
                        onDismissRequest = { showAppearance = false },
                        title = { Text("Appearance and previews") },
                        text = {
                            Column {
                                for (choice in JournalAppearance.entries) {
                                    TextButton(onClick = {
                                        appearance = choice
                                        preferences.edit().putString("theme", choice.name).apply()
                                    }) { Text(if (appearance == choice) "${choice.title} ✓" else choice.title) }
                                }
                                TextButton(onClick = {
                                    showStarters = !showStarters
                                    preferences.edit().putBoolean("starters", showStarters).apply()
                                }) { Text(if (showStarters) "Hide note starters" else "Show note starters") }
                            }
                        },
                        confirmButton = { TextButton(onClick = { showAppearance = false }) { Text("Done") } },
                    )
                }
                val status = RecordingService.status.collectAsStateWithLifecycle().value
                val preferRecording = recordFromWidget && (status == RecordingStatus.Starting ||
                    status is RecordingStatus.Recording || status is RecordingStatus.Paused || status == RecordingStatus.Saving)
                LaunchedEffect(status) {
                    val activePreview = playback.status.value?.id?.startsWith("preview:") == true
                    if (status !is RecordingStatus.Paused && activePreview) playback.stop()
                }
                var showBackup by rememberSaveable { mutableStateOf(false) }
                if (showBackup && !preferRecording) {
                    BackHandler { showBackup = false }
                    BackupScreen(onBack = { showBackup = false })
                    return@JournalTheme
                }
                VoiceScreen(
                    status = status,
                    saved = VoiceUndo.recentSave.collectAsStateWithLifecycle().value,
                    entries = history.journalEntries.collectAsStateWithLifecycle().value,
                    editor = noteSession.editor.collectAsStateWithLifecycle().value.takeUnless { preferRecording },
                    savingNote = noteSession.saving.collectAsStateWithLifecycle().value,
                    journalUndo = journalUndo.collectAsStateWithLifecycle().value,
                    onNewNote = { seed -> openNote(seed = seed) },
                    onEditNote = { log -> openNote(existingId = log.id) },
                    onNoteChange = ::changeNote,
                    onFinishNote = ::finishNote,
                    onDelete = ::deleteLog,
                    onJournalUndo = ::undoJournalAction,
                    playback = playback,
                    notice = notice.collectAsStateWithLifecycle().value,
                    onRecord = {
                        pendingStart = true
                        startWhenVisible()
                    },
                    onStop = { id ->
                        playback.stop()
                        startService(RecordingService.stopIntent(this, id))
                    },
                    onPause = { id, resume ->
                        playback.stop()
                        startService(RecordingService.pauseIntent(this, id, resume))
                    },
                    onPreview = { id -> playback.toggle("preview:$id", history.audioFile(id)) },
                    onPlay = { id ->
                        notice.value = null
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
                    onAppearance = { showAppearance = true },
                    extras = if (showStarters) ({ CaptureTools(onNote = { seed -> openNote(seed = seed) }) }) else null,
                )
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
        runHistoryAction("Couldn’t load your history. Existing logs were kept.") { history.open() }
    }

    override fun onStop() {
        playback.stop()
        super.onStop()
    }

    private fun startWhenVisible() {
        if (!pendingStart || requestingPermissions) return
        pendingStart = false
        when (RecordingService.status.value) {
            RecordingStatus.Starting, is RecordingStatus.Recording, is RecordingStatus.Paused, RecordingStatus.Saving -> return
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

    private fun openNote(existingId: String? = null, seed: String? = null) {
        if (noteSession.opening || noteSession.editor.value != null) return
        notice.value = null
        playback.stop()
        noteSession.opening = true
        lifecycleScope.launch {
            try {
                val savedNote = withContext(Dispatchers.IO) {
                    history.open()
                    if (existingId != null) {
                        history.journalEntries.value.filterIsInstance<TextLog>()
                            .firstOrNull { it.id == existingId && it.trashedAtMillis == null }
                    } else if (seed == null) {
                        history.latestDraft()
                    } else {
                        null
                    }
                }
                noteSession.editor.value = savedNote?.let(NoteEditor::from) ?: NoteEditor.new(seed.orEmpty())
            } catch (error: Exception) {
                Log.w("NoteEditor", "Could not open note", error)
                notice.value = ScreenNotice("Couldn’t open the note.")
            } finally {
                noteSession.opening = false
            }
        }
    }

    private fun changeNote(text: String) {
        val editor = noteSession.editor.value ?: return
        if (noteSession.saving.value) return
        if (text.toByteArray().size > MAX_NOTE_UTF8_BYTES) {
            notice.value = ScreenNotice("This note has reached its 512 KB size limit.")
            return
        }
        notice.value = null
        val updated = editor.copy(text = text)
        noteSession.editor.value = updated
        val noticeTarget = notice
        noteAutosave.submit(updated).invokeOnCompletion { error ->
            if (error != null) noticeTarget.value = ScreenNotice("Couldn’t autosave this edit. Try again before closing.")
        }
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
                    journalUndo.value = JournalUndo(editor.id, deleted = false, SystemClock.elapsedRealtime())
                }
            } catch (error: Exception) {
                Log.w("NoteEditor", "Could not finish note", error)
                notice.value = ScreenNotice("Couldn’t save this edit. Your note is still open.")
            } finally {
                noteSession.saving.value = false
            }
        }
    }

    private fun deleteLog(entry: JournalEntry) {
        if (playback.status.value?.id == entry.id) playback.stop()
        lifecycleScope.launch {
            try {
                withContext(Dispatchers.IO) { history.moveToTrash(entry.id, System.currentTimeMillis()) }
                journalUndo.value = JournalUndo(entry.id, deleted = true, SystemClock.elapsedRealtime())
            } catch (error: Exception) {
                Log.w("VoiceHistory", "Could not move log to Trash", error)
                notice.value = ScreenNotice("Couldn’t move this log to Trash.")
            }
        }
    }

    private fun undoJournalAction(action: JournalUndo) {
        if (journalUndo.value != action || SystemClock.elapsedRealtime() >= action.deadline) return
        journalUndo.value = null
        runHistoryAction("Couldn’t undo the last action.") {
            if (action.deleted) history.restore(action.id, System.currentTimeMillis())
            else history.moveToTrash(action.id, System.currentTimeMillis())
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
    var opening = false
}

internal data class JournalUndo(val id: String, val deleted: Boolean, val startedAtMillis: Long) {
    val deadline: Long get() = startedAtMillis + 10_000
}

internal data class ScreenNotice(val message: String, val offerSettings: Boolean = false)
