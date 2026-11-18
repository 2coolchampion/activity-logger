package io.github.twocoolchampion.activitylogger

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

open class MainActivity : ComponentActivity() {
    protected open val recordFromWidget: Boolean = false

    private lateinit var history: VoiceHistory
    private lateinit var playback: VoicePlayback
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
        pendingStart = savedInstanceState?.getBoolean(PENDING_START) ?: recordFromWidget
        requestingPermissions = savedInstanceState?.getBoolean(REQUESTING_PERMISSIONS) ?: false
        history = VoiceHistory.get(this)
        playback = VoicePlayback(this) { notice.value = ScreenNotice(it) }

        setContent {
            VoiceScreen(
                status = RecordingService.status.collectAsStateWithLifecycle().value,
                saved = VoiceUndo.recentSave.collectAsStateWithLifecycle().value,
                entries = history.entries.collectAsStateWithLifecycle().value,
                playingId = playback.playingId.collectAsStateWithLifecycle().value,
                notice = notice.collectAsStateWithLifecycle().value,
                onRecord = {
                    pendingStart = true
                    startWhenVisible()
                },
                onStop = { id -> startService(RecordingService.stopIntent(this, id)) },
                onPlay = { id ->
                    notice.value = null
                    playback.toggle(id, history.audioFile(id))
                },
                onUndo = { saved ->
                    if (playback.playingId.value == saved.id) playback.stop()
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
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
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
    }

    override fun onStart() {
        super.onStart()
        runHistoryAction("Couldn’t load your voice history.") { history.open() }
    }

    override fun onStop() {
        playback.stop()
        super.onStop()
    }

    private fun startWhenVisible() {
        if (!pendingStart || requestingPermissions) return
        pendingStart = false
        when (RecordingService.status.value) {
            RecordingStatus.Starting, is RecordingStatus.Recording, RecordingStatus.Saving -> return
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
        const val PENDING_START = "pending-recording"
        const val REQUESTING_PERMISSIONS = "requesting-recording-permissions"
    }
}

class WidgetRecordingActivity : MainActivity() {
    override val recordFromWidget = true
}

internal data class ScreenNotice(val message: String, val offerSettings: Boolean = false)
