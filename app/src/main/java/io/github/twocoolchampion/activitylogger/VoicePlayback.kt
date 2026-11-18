package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.util.Log
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal class VoicePlayback(context: Context, private val onFailure: (String) -> Unit) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(attributes)
        .setOnAudioFocusChangeListener { if (it < 0) stop() }
        .build()
    private val current = MutableStateFlow<String?>(null)
    private var player: MediaPlayer? = null
    private var ownsFocus = false

    val playingId = current.asStateFlow()

    fun toggle(id: String, file: File) {
        val wasPlaying = current.value == id
        stop()
        if (wasPlaying) return

        try {
            val next = MediaPlayer()
            player = next
            current.value = id
            next.setAudioAttributes(attributes)
            next.setDataSource(file.absolutePath)
            next.setOnPreparedListener {
                if (player === it) startPlayback(it)
            }
            next.setOnCompletionListener { if (player === it) stop() }
            next.setOnErrorListener { source, _, _ ->
                if (player === source) fail()
                true
            }
            next.prepareAsync()
        } catch (error: Exception) {
            Log.w("VoicePlayback", "Could not open voice log", error)
            fail()
        }
    }

    private fun startPlayback(prepared: MediaPlayer) {
        try {
            ownsFocus = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            if (ownsFocus) {
                prepared.start()
            } else {
                fail()
            }
        } catch (error: RuntimeException) {
            Log.w("VoicePlayback", "Could not play voice log", error)
            fail()
        }
    }

    fun stop() {
        val previous = player
        player = null
        previous?.release()
        if (ownsFocus) audio.abandonAudioFocusRequest(focus)
        ownsFocus = false
        current.value = null
    }

    private fun fail() {
        stop()
        onFailure("Couldn’t play this voice log.")
    }
}
