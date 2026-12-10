package io.github.twocoolchampion.activitylogger

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.SystemClock
import java.io.File
import java.io.IOException

/** Confirm the device can open the recording and decode PCM before committing the restore. */
internal fun verifyRestoredRecording(file: File) {
    val playable =
        try {
            file.length() > 0 && decodesAudio(file)
        } catch (error: Exception) {
            if (
                error !is IOException &&
                    error !is IllegalArgumentException &&
                    error !is IllegalStateException
            ) {
                throw error
            }
            throw UnplayableBackupRecording(error)
        }
    if (!playable) throw UnplayableBackupRecording()
}

private class UnplayableBackupRecording(cause: Throwable? = null) :
    IllegalArgumentException("A backed-up recording could not be played on this device.", cause)

private fun decodesAudio(file: File): Boolean {
    val source = MediaExtractor()
    try {
        source.setDataSource(file.absolutePath)
        val track =
            (0 until source.trackCount).firstOrNull { index ->
                source
                    .getTrackFormat(index)
                    .getString(MediaFormat.KEY_MIME)
                    ?.startsWith("audio/") == true
            } ?: return false
        val format = source.getTrackFormat(track)
        val mimeType = requireNotNull(format.getString(MediaFormat.KEY_MIME))
        source.selectTrack(track)
        val decoder = MediaCodec.createDecoderByType(mimeType)
        try {
            decoder.configure(format, null, null, 0)
            decoder.start()
            return decodesSample(source, decoder)
        } finally {
            decoder.release()
        }
    } finally {
        source.release()
    }
}

private fun decodesSample(source: MediaExtractor, decoder: MediaCodec): Boolean {
    val deadline = SystemClock.elapsedRealtime() + 5_000
    val info = MediaCodec.BufferInfo()
    var inputFinished = false
    while (SystemClock.elapsedRealtime() < deadline) {
        if (!inputFinished) {
            val index = decoder.dequeueInputBuffer(10_000)
            if (index >= 0) {
                val buffer = checkNotNull(decoder.getInputBuffer(index)).apply { clear() }
                val size = source.readSampleData(buffer, 0)
                if (size < 0) {
                    decoder.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                    inputFinished = true
                } else {
                    decoder.queueInputBuffer(index, 0, size, source.sampleTime, 0)
                    source.advance()
                }
            }
        }
        val index = decoder.dequeueOutputBuffer(info, 10_000)
        if (index >= 0) {
            decoder.releaseOutputBuffer(index, false)
            if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0)
                return true
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return false
        }
    }
    return false
}
