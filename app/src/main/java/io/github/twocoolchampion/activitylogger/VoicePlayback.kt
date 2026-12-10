package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class PlaybackStatus(
    val id: String,
    val positionMillis: Long = 0,
    val durationMillis: Long = 0,
    val playing: Boolean = false,
    val loop: Boolean = false,
    val skipSilence: Boolean = false,
    val speed: Float = 1f,
)

@OptIn(UnstableApi::class)
internal class VoicePlayback(context: Context, private val onFailure: (String) -> Unit) {
    private val app = context.applicationContext
    private val handler = Handler(Looper.getMainLooper())
    private val state = MutableStateFlow<PlaybackStatus?>(null)
    val status = state.asStateFlow()
    private var player: ExoPlayer? = null
    private val tick =
        object : Runnable {
            override fun run() {
                val current = player ?: return
                update(current)
                handler.postDelayed(this, if (current.isPlaying) 100L else 300L)
            }
        }

    fun toggle(id: String, file: File) {
        val current = player
        if (current != null && state.value?.id == id) {
            if (current.playWhenReady && current.playbackState != Player.STATE_ENDED)
                current.pause()
            else {
                if (current.playbackState == Player.STATE_ENDED) current.seekTo(0)
                current.play()
            }
            return
        }
        open(id, file, autoplay = true)
    }

    fun open(id: String, file: File, autoplay: Boolean = false, positionMillis: Long = 0) {
        if (player != null && state.value?.id == id) return
        stop()
        try {
            val opened = ExoPlayer.Builder(app).build()
            player = opened
            state.value = PlaybackStatus(id, positionMillis = positionMillis, playing = autoplay)
            opened.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
                    .build(),
                true,
            )
            opened.addListener(
                object : Player.Listener {
                    override fun onEvents(player: Player, events: Player.Events) {
                        if (this@VoicePlayback.player === opened) update(opened)
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        if (player === opened) failed()
                    }
                }
            )
            opened.setMediaItem(MediaItem.fromUri(android.net.Uri.fromFile(file)), positionMillis)
            opened.playWhenReady = autoplay
            opened.prepare()
            handler.post(tick)
        } catch (_: RuntimeException) {
            failed()
        }
    }

    fun resetOptions() {
        loop(false)
        skipSilence(false)
        speed(1f)
    }

    fun seek(position: Long) {
        val current = player ?: return
        val target = position.coerceAtLeast(0)
        val duration = current.duration
        current.seekTo(if (duration >= 0) target.coerceAtMost(duration) else target)
        update(current)
    }

    fun skip(deltaMillis: Long) {
        player?.let { seek(it.currentPosition + deltaMillis) }
    }

    fun loop(enabled: Boolean) {
        player?.apply {
            repeatMode = if (enabled) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
        }
    }

    fun skipSilence(enabled: Boolean) {
        player?.skipSilenceEnabled = enabled
    }

    fun speed(rate: Float) {
        player?.setPlaybackSpeed(rate)
    }

    fun stop() {
        handler.removeCallbacks(tick)
        val current = player
        player = null
        current?.release()
        state.value = null
    }

    private fun failed() {
        stop()
        onFailure("Couldn’t play this recording.")
    }

    private fun update(current: ExoPlayer) {
        val previous = state.value ?: return
        state.value =
            previous.copy(
                positionMillis = current.currentPosition.coerceAtLeast(0),
                durationMillis = current.duration.coerceAtLeast(0),
                playing = current.playWhenReady && current.playbackState != Player.STATE_ENDED,
                loop = current.repeatMode == Player.REPEAT_MODE_ONE,
                skipSilence = current.skipSilenceEnabled,
                speed = current.playbackParameters.speed,
            )
    }
}
