package io.github.twocoolchampion.activitylogger

import android.app.Application

class ActivityLoggerApplication : Application() {
    internal val voiceHistory by lazy { VoiceHistory(this) }
}
