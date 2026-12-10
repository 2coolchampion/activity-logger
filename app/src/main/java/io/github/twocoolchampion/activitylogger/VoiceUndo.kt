package io.github.twocoolchampion.activitylogger

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal object VoiceUndo {
    private const val WINDOW_MILLIS = 10_000L
    private const val NOTIFICATION_ID = 2

    private val latest = MutableStateFlow<RecordingStatus.Saved?>(null)
    val recentSave = latest.asStateFlow()

    fun deadline(saved: RecordingStatus.Saved) = saved.savedAtElapsed + WINDOW_MILLIS

    @Synchronized
    fun offer(context: Context, saved: RecordingStatus.Saved) {
        latest.value = saved
        val remaining = deadline(saved) - SystemClock.elapsedRealtime()
        if (remaining <= 0) return

        val action =
            PendingIntent.getBroadcast(
                context,
                0,
                UndoVoiceLogReceiver.intent(context, saved.id, deadline(saved)),
                PendingIntent.FLAG_IMMUTABLE,
            )
        val open =
            PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE,
            )
        val notification =
            NotificationCompat.Builder(context, RecordingService.CHANNEL)
                .setSmallIcon(R.drawable.ic_microphone)
                .setContentTitle(
                    if (saved.interrupted) "Interrupted recording saved" else "Voice log saved"
                )
                .setContentIntent(open)
                .setAutoCancel(true)
                .setTimeoutAfter(remaining)
                .addAction(0, "Undo", action)
                .build()
        context
            .getSystemService(NotificationManager::class.java)
            .notify(NOTIFICATION_ID, notification)
    }

    @Synchronized
    fun consume(context: Context, id: String, expiresAt: Long) {
        if (
            SystemClock.elapsedRealtime() >= expiresAt || latest.value?.id?.let { it != id } == true
        )
            return
        VoiceHistory.get(context).moveToTrash(id, System.currentTimeMillis())
        latest.value = null
        context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }
}

class UndoVoiceLogReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(LOG_ID) ?: return
        val expiresAt = intent.getLongExtra(EXPIRES_AT, 0)
        val result = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                VoiceUndo.consume(context.applicationContext, id, expiresAt)
            } catch (error: Exception) {
                Log.w("VoiceUndo", "Could not move voice log to Trash", error)
            } finally {
                result.finish()
            }
        }
    }

    companion object {
        private const val LOG_ID = "voice-log"
        private const val EXPIRES_AT = "undo-expires-at"

        internal fun intent(context: Context, id: String, expiresAt: Long) =
            Intent(context, UndoVoiceLogReceiver::class.java)
                .setData(Uri.fromParts("activity-logger-undo", id, null))
                .putExtra(LOG_ID, id)
                .putExtra(EXPIRES_AT, expiresAt)
    }
}
