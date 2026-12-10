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
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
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
    private lateinit var noteSession: NoteEditorSession
    private val journalUndo = MutableStateFlow<JournalUndo?>(null)
    private var pendingStart = false
    private var requestingPermissions = false
    private val notice = MutableStateFlow<ScreenNotice?>(null)

    private val permissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
            requestingPermissions = false
            if (result.isNotEmpty() && result.values.all { it }) {
                pendingStart = true
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) startWhenVisible()
            } else {
                val message =
                    if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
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
            registerCaptureShortcuts(
                this,
                WidgetRecordingActivity::class.java,
                WidgetNoteActivity::class.java,
            )
        }
        pendingStart = savedInstanceState?.getBoolean(PENDING_START) ?: recordFromWidget
        requestingPermissions = savedInstanceState?.getBoolean(REQUESTING_PERMISSIONS) ?: false
        playback = VoicePlayback(this) { notice.value = ScreenNotice(it) }
        val journalApp = application as ActivityLoggerApplication
        history = journalApp.voiceHistory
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
                mutableStateOf(
                    JournalAppearance.entries.firstOrNull {
                        it.name == preferences.getString("theme", null)
                    } ?: JournalAppearance.SYSTEM
                )
            }
            var showStarters by rememberSaveable {
                mutableStateOf(preferences.getBoolean("starters", true))
            }
            var showHistorySettings by rememberSaveable { mutableStateOf(false) }
            var showAppearance by rememberSaveable { mutableStateOf(false) }
            JournalTheme(appearance) {
                val lightChrome = MaterialTheme.colorScheme.surface.luminance() > 0.5f
                SideEffect {
                    WindowCompat.getInsetsController(window, window.decorView).apply {
                        isAppearanceLightStatusBars = lightChrome
                        isAppearanceLightNavigationBars = lightChrome
                    }
                }
                if (showHistorySettings) {
                    AlertDialog(
                        onDismissRequest = { showHistorySettings = false },
                        title = { Text("Note history") },
                        text = { NoteHistorySettings() },
                        confirmButton = {
                            TextButton(onClick = { showHistorySettings = false }) { Text("Close") }
                        },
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
                                        Modifier.fillMaxWidth()
                                            .selectable(
                                                selected = appearance == choice,
                                                role = Role.RadioButton,
                                                onClick = {
                                                    appearance = choice
                                                    preferences
                                                        .edit()
                                                        .putString("theme", choice.name)
                                                        .apply()
                                                },
                                            )
                                            .padding(vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(choice.title, Modifier.weight(1f))
                                        RadioButton(selected = appearance == choice, onClick = null)
                                    }
                                }
                                Row(
                                    Modifier.fillMaxWidth()
                                        .toggleable(
                                            value = showStarters,
                                            role = Role.Switch,
                                            onValueChange = { enabled ->
                                                showStarters = enabled
                                                preferences
                                                    .edit()
                                                    .putBoolean("starters", enabled)
                                                    .apply()
                                            },
                                        )
                                        .padding(vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("Note starters", Modifier.weight(1f))
                                    Switch(checked = showStarters, onCheckedChange = null)
                                }
                            }
                        },
                        confirmButton = {
                            TextButton(onClick = { showAppearance = false }) { Text("Done") }
                        },
                    )
                }
                JournalRoute(
                    app = journalApp,
                    playback = playback,
                    journalUndo = journalUndo,
                    notice = notice,
                    onNotice = { notice.value = it },
                    preferNoteWidget = noteFromWidget,
                    onNewNote = { seed -> openNote(seed = seed) },
                    onEditNote = { id -> openNote(existingId = id) },
                    onFinishNote = ::finishNote,
                    onMoveToTrash = ::deleteLogs,
                    onJournalUndo = ::undoJournalAction,
                    onRecord = {
                        pendingStart = true
                        startWhenVisible()
                    },
                    onSettings = ::openAppSettings,
                    onFirstPhoneStaging =
                        if (BuildConfig.ENABLE_CLOUD_SYNC && !recordFromWidget && !noteFromWidget)
                            ({
                                startActivity(
                                    Intent(this@MainActivity, FirstPhoneStagingActivity::class.java)
                                )
                            })
                        else null,
                    onAppearance = { showAppearance = true },
                    onHistorySettings = { showHistorySettings = true },
                    extras =
                        if (showStarters)
                            ({ CaptureTools(onNote = { seed -> openNote(seed = seed) }) })
                        else null,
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
        runHistoryAction("Couldn’t load your history. Existing logs were kept.") {
            history.open()
            CloudSync.enqueueIfNeeded(applicationContext, history, pullUpdates = true)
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
            is RecordingStatus.Starting,
            is RecordingStatus.Recording,
            is RecordingStatus.Paused,
            RecordingStatus.Saving -> return
            else -> Unit
        }
        notice.value = null
        val missing = buildList {
            if (!hasPermission(Manifest.permission.RECORD_AUDIO))
                add(Manifest.permission.RECORD_AUDIO)
            if (
                Build.VERSION.SDK_INT >= 33 &&
                    !hasPermission(Manifest.permission.POST_NOTIFICATIONS)
            ) {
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
        if (
            !notifications.areNotificationsEnabled() ||
                notifications.getNotificationChannel(RecordingService.CHANNEL)?.importance ==
                    NotificationManager.IMPORTANCE_NONE
        ) {
            notice.value =
                ScreenNotice(
                    "Enable recording notifications to use Stop & Save in the background.",
                    true,
                )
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
                val savedNote =
                    existingId?.let { id ->
                        withContext(Dispatchers.IO) {
                            history.getNote(id)?.takeIf { it.trashedAtMillis == null }
                        }
                    }
                if (savedNote == null && existingId != null) {
                    notice.value = ScreenNotice("This note is no longer available.")
                } else {
                    noteSession.open(
                        savedNote?.let(NoteEditor::from) ?: NoteEditor.new(seed.orEmpty())
                    )
                }
            } catch (error: Exception) {
                Log.w("NoteEditor", "Could not open note", error)
                notice.value = ScreenNotice("Couldn’t open the note.")
            } finally {
                noteSession.opening = false
            }
        }
    }

    private fun finishNote() {
        val finish = noteSession.finish()
        notice.value = null
        if (finish == null) return
        lifecycleScope.launch {
            finish.await()?.let { saved ->
                journalUndo.value =
                    JournalUndo(setOf(saved.id), deleted = false, SystemClock.elapsedRealtime())
            }
        }
    }

    private fun deleteLogs(ids: Set<String>) {
        if (playback.status.value?.id in ids) playback.stop()
        lifecycleScope.launch {
            try {
                val moved =
                    withContext(Dispatchers.IO) {
                        history.moveToTrash(ids, System.currentTimeMillis())
                    }
                if (moved.isNotEmpty()) {
                    journalUndo.value =
                        JournalUndo(moved, deleted = true, SystemClock.elapsedRealtime())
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
        startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(android.net.Uri.fromParts("package", packageName, null))
        )
    }

    private fun runHistoryAction(message: String, action: () -> Unit) {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { runCatching(action) }
                .onFailure {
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

internal data class JournalUndo(
    val ids: Set<String>,
    val deleted: Boolean,
    val startedAtMillis: Long,
) {
    val deadline: Long
        get() = startedAtMillis + 10_000
}

internal data class ScreenNotice(val message: String, val offerSettings: Boolean = false)
