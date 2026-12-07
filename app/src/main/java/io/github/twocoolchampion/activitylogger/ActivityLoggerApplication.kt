package io.github.twocoolchampion.activitylogger

import android.app.Application
import java.io.File

class ActivityLoggerApplication : Application() {
    internal val waveforms by lazy { VoiceWaveforms(File(cacheDir, "voice-waveforms-v1")) }
    internal val voiceHistory by lazy {
        VoiceHistory(
            this,
            waveforms,
            enableCloudSync = BuildConfig.ENABLE_CLOUD_SYNC,
            onMigrationOutboxChanged = { history -> CloudSync.enqueueIfNeeded(this, history) },
        )
    }
    internal val noteEditorSession = NoteEditorSession()
    internal val noteAutosave by lazy { NoteAutosave(voiceHistory) }
    internal val noteSharing = NoteSharing()
}
