package io.github.twocoolchampion.activitylogger

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal sealed interface RecordingStatus {
    data object Idle : RecordingStatus

    data class Starting(val id: String) : RecordingStatus

    data class Recording(val id: String, val startedAtElapsed: Long, val previousMillis: Long = 0) :
        RecordingStatus

    data class Paused(
        val id: String,
        val elapsedMillis: Long,
        val previewReady: Boolean,
        val waveform: List<Float>,
    ) : RecordingStatus

    data object Saving : RecordingStatus

    data class Saved(val id: String, val savedAtElapsed: Long, val interrupted: Boolean) :
        RecordingStatus

    data class Failed(val message: String) : RecordingStatus
}

class RecordingService : Service() {
    private val thread = HandlerThread("voice-recording")
    private val main = Handler(Looper.getMainLooper())
    private lateinit var worker: Handler
    private lateinit var history: VoiceHistory
    private lateinit var notifications: NotificationManager

    // The main thread owns the active command ID. The worker owns the recorder.
    private var activeId: String? = null
    private var recorder: MediaRecorder? = null
    private var session: CaptureSession? = null

    private data class CaptureSession(
        val id: String,
        val segments: RecordingSegments,
        var previousMillis: Long = 0,
        var startedAt: Long = 0,
        val waveform: CaptureWaveform = CaptureWaveform(),
    )

    private val sampleAmplitude =
        object : Runnable {
            override fun run() {
                val microphone = recorder ?: return
                val peak = runCatching { microphone.maxAmplitude }.getOrDefault(0)
                val amplitude = kotlin.math.sqrt(peak.coerceIn(0, 32767) / 32767f)
                session?.let { capture ->
                    val elapsed =
                        capture.previousMillis +
                            (SystemClock.elapsedRealtime() - capture.startedAt).coerceAtLeast(0)
                    capture.waveform.add(elapsed, amplitude)
                }
                amplitudeValues.value = (amplitudeValues.value + amplitude).takeLast(84)
                worker.postDelayed(this, 70)
            }
        }
    private var recordingCallback: AudioManager.AudioRecordingCallback? = null

    override fun onCreate() {
        super.onCreate()
        thread.start()
        worker = Handler(thread.looper)
        history = VoiceHistory.get(this)
        notifications = getSystemService(NotificationManager::class.java)
        ensureChannel(this)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            START -> if (activeId == null) startRecording()
            STOP -> {
                val id = activeId
                if (id == null) {
                    stopSelf(startId)
                } else if (id == intent.getStringExtra(RECORDING_ID)) {
                    worker.post { finishRecording(id, interrupted = false) }
                }
            }
            CANCEL ->
                activeId
                    ?.takeIf { it == intent.getStringExtra(RECORDING_ID) }
                    ?.let { id -> worker.post { cancelRecording(id) } }
            PAUSE ->
                activeId
                    ?.takeIf { it == intent.getStringExtra(RECORDING_ID) }
                    ?.let { id -> worker.post { pauseRecording(id) } }
            RESUME ->
                activeId
                    ?.takeIf { it == intent.getStringExtra(RECORDING_ID) }
                    ?.let { id ->
                        worker.post {
                            if (session?.id == id && recorder == null)
                                openMicrophone(id, resuming = true)
                        }
                    }
            else -> if (activeId == null) stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    private fun startRecording() {
        val id = UUID.randomUUID().toString()
        activeId = id
        amplitudeValues.value = emptyList()
        mutableStatus.value = RecordingStatus.Starting(id)
        try {
            val type =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                } else {
                    0
                }
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification(id, ready = false),
                type,
            )
        } catch (error: RuntimeException) {
            Log.w(TAG, "Could not promote recording service", error)
            finishCommand(
                id,
                RecordingStatus.Failed("Couldn’t open the microphone. Try again with the app open."),
            )
            return
        }
        worker.post { openMicrophone(id) }
    }

    private fun openMicrophone(id: String, resuming: Boolean = false) {
        try {
            val capture =
                if (resuming) checkNotNull(session)
                else {
                    CaptureSession(id, RecordingSegments(history.begin(id))).also { session = it }
                }
            val file = capture.segments.next()
            val microphone = newRecorder()
            recorder = microphone
            microphone.setOnErrorListener { source, _, _ ->
                if (recorder === source) finishRecording(id, interrupted = true)
            }
            microphone.setAudioSource(MediaRecorder.AudioSource.MIC)
            microphone.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            microphone.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            microphone.setAudioEncodingBitRate(96_000)
            microphone.setAudioSamplingRate(44_100)
            microphone.setOutputFile(file.absolutePath)
            microphone.prepare()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val callback =
                    object : AudioManager.AudioRecordingCallback() {
                        override fun onRecordingConfigChanged(
                            configs: List<AudioRecordingConfiguration>
                        ) {
                            if (
                                recorder === microphone &&
                                    microphone.activeRecordingConfiguration?.isClientSilenced ==
                                        true
                            ) {
                                finishRecording(id, interrupted = true)
                            }
                        }
                    }
                microphone.registerAudioRecordingCallback(
                    { command -> worker.post(command) },
                    callback,
                )
                recordingCallback = callback
            }
            microphone.start()
            val startedAt = SystemClock.elapsedRealtime()
            capture.startedAt = startedAt
            val previousMillis = capture.previousMillis
            if (!resuming) {
                val startedAtWall = System.currentTimeMillis()
                runCatching { history.markStarted(id, startedAtWall) }
                    .onFailure { Log.w(TAG, "Could not update the capture timestamp", it) }
            }
            worker.post(sampleAmplitude)
            main.post {
                if (activeId == id) {
                    notifications.notify(NOTIFICATION_ID, notification(id, ready = true))
                    mutableStatus.value = RecordingStatus.Recording(id, startedAt, previousMillis)
                }
            }
        } catch (error: Exception) {
            Log.w(TAG, "Could not start recording", error)
            releaseRecorder()
            session = null
            val saved = runCatching { history.finish(id, interrupted = true) }.getOrDefault(false)
            val outcome =
                if (saved) {
                    RecordingStatus.Saved(id, SystemClock.elapsedRealtime(), interrupted = true)
                } else {
                    RecordingStatus.Failed(
                        "Couldn’t start recording. Check microphone access and available storage."
                    )
                }
            main.post { finishCommand(id, outcome) }
        }
    }

    private fun pauseRecording(id: String) {
        val capture = session?.takeIf { it.id == id } ?: return
        val microphone = recorder ?: return
        capture.previousMillis +=
            (SystemClock.elapsedRealtime() - capture.startedAt).coerceAtLeast(0)
        runCatching { microphone.stop() }
            .onFailure { Log.w(TAG, "Could not close the recording segment", it) }
        releaseRecorder()
        val ready =
            runCatching { capture.segments.assemble() }
                .onFailure { Log.w(TAG, "Could not prepare the recording preview", it) }
                .getOrDefault(false)
        val elapsed = capture.previousMillis
        val waveform = capture.waveform.snapshot(elapsed)
        main.post {
            if (activeId == id) {
                notifications.notify(NOTIFICATION_ID, notification(id, ready = true, paused = true))
                mutableStatus.value = RecordingStatus.Paused(id, elapsed, ready, waveform)
            }
        }
    }

    private fun cancelRecording(id: String) {
        if (session?.id != id) return
        session = null
        releaseRecorder()
        val result =
            runCatching { history.discardPending(id) }
                .onFailure { Log.w(TAG, "Could not discard the recording", it) }
        main.post {
            if (result.isSuccess) finishCommand(id, RecordingStatus.Idle)
            else
                finishCommand(
                    id,
                    RecordingStatus.Failed(
                        "Couldn’t discard the recording. It will be checked when the app opens."
                    ),
                )
        }
    }

    private fun finishRecording(id: String, interrupted: Boolean) {
        val capture = session?.takeIf { it.id == id } ?: return
        session = null
        main.post { if (activeId == id) mutableStatus.value = RecordingStatus.Saving }
        val elapsed =
            capture.previousMillis +
                if (recorder == null) 0L
                else (SystemClock.elapsedRealtime() - capture.startedAt).coerceAtLeast(0L)
        val stopped =
            runCatching { recorder?.stop() }
                .onFailure { Log.w(TAG, "Recorder could not finalize normally", it) }
                .isSuccess
        releaseRecorder()
        val wasInterrupted = interrupted || !stopped
        val outcome =
            try {
                if (history.finish(id, wasInterrupted)) {
                    if (!wasInterrupted) {
                        (application as ActivityLoggerApplication)
                            .waveforms
                            .save(history.audioFile(id), capture.waveform.snapshot(elapsed))
                    }
                    RecordingStatus.Saved(id, SystemClock.elapsedRealtime(), wasInterrupted)
                } else {
                    RecordingStatus.Failed("No playable audio was saved. Try a longer recording.")
                }
            } catch (error: Exception) {
                Log.w(TAG, "Could not index the recording", error)
                RecordingStatus.Failed(
                    "Couldn’t add this recording to history. Reopen the app to retry recovery."
                )
            }
        main.post { finishCommand(id, outcome) }
    }

    private fun releaseRecorder() {
        worker.removeCallbacks(sampleAmplitude)
        val microphone = recorder ?: return
        recorder = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            recordingCallback?.let { callback ->
                runCatching { microphone.unregisterAudioRecordingCallback(callback) }
                    .onFailure { Log.w(TAG, "Could not release recording callback", it) }
            }
        }
        recordingCallback = null
        runCatching { microphone.release() }
            .onFailure { Log.w(TAG, "Could not release microphone", it) }
    }

    private fun finishCommand(id: String, outcome: RecordingStatus) {
        if (activeId != id) return
        activeId = null
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        mutableStatus.value = outcome
        if (outcome is RecordingStatus.Saved) {
            runCatching { VoiceUndo.offer(this, outcome) }
                .onFailure { Log.w(TAG, "Could not show the saved recording notification", it) }
        }
        stopSelf()
    }

    override fun onDestroy() {
        activeId?.let { id ->
            activeId = null
            mutableStatus.value =
                RecordingStatus.Failed("Recording stopped before saving completed.")
            worker.post { finishRecording(id, interrupted = true) }
        }
        thread.quitSafely()
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun newRecorder(): MediaRecorder =
        if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else MediaRecorder()

    private fun notification(id: String, ready: Boolean, paused: Boolean = false): Notification {
        val open =
            PendingIntent.getActivity(
                this,
                0,
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE,
            )
        val stop =
            PendingIntent.getService(this, 0, stopIntent(this, id), PendingIntent.FLAG_IMMUTABLE)
        val cancel =
            PendingIntent.getService(this, 0, cancelIntent(this, id), PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_microphone)
            .setContentTitle(
                when {
                    paused -> "Recording paused"
                    ready -> getString(R.string.recording_notification)
                    else -> "Opening microphone"
                }
            )
            .setContentText(getString(R.string.recording_notification_text))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, getString(R.string.stop_and_save), stop)
            .addAction(0, "Discard recording", cancel)
            .build()
    }

    companion object {
        private const val TAG = "VoiceRecording"
        private const val START = "start-recording"
        private const val STOP = "stop-recording"
        private const val CANCEL = "cancel-recording"
        private const val PAUSE = "pause-recording"
        private const val RESUME = "resume-recording"
        private const val RECORDING_ID = "recording-id"
        private const val NOTIFICATION_ID = 1
        internal const val CHANNEL = "recording"

        private val mutableStatus = MutableStateFlow<RecordingStatus>(RecordingStatus.Idle)
        internal val status = mutableStatus.asStateFlow()
        private val amplitudeValues = MutableStateFlow<List<Float>>(emptyList())
        internal val amplitudes = amplitudeValues.asStateFlow()

        internal fun startIntent(context: Context) =
            Intent(context, RecordingService::class.java).setAction(START)

        internal fun pauseIntent(context: Context, id: String, resume: Boolean) =
            Intent(context, RecordingService::class.java)
                .setAction(if (resume) RESUME else PAUSE)
                .putExtra(RECORDING_ID, id)

        internal fun cancelIntent(context: Context, id: String) =
            Intent(context, RecordingService::class.java)
                .setAction(CANCEL)
                .setData(Uri.fromParts("activity-logger-recording", id, null))
                .putExtra(RECORDING_ID, id)

        internal fun stopIntent(context: Context, id: String) =
            Intent(context, RecordingService::class.java)
                .setAction(STOP)
                .setData(Uri.fromParts("activity-logger-recording", id, null))
                .putExtra(RECORDING_ID, id)

        internal fun ensureChannel(context: Context) {
            context
                .getSystemService(NotificationManager::class.java)
                .createNotificationChannel(
                    NotificationChannel(
                        CHANNEL,
                        context.getString(R.string.recording_channel),
                        NotificationManager.IMPORTANCE_LOW,
                    )
                )
        }
    }
}
