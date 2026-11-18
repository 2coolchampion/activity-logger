package io.github.twocoolchampion.activitylogger

import android.app.Application

class ActivityLoggerApplication : Application() {
    internal val voiceHistory by lazy { VoiceHistory(this) }
    internal val noteEditorSession = NoteEditorSession()
    internal val noteAutosave by lazy { NoteAutosave(voiceHistory) }
}
