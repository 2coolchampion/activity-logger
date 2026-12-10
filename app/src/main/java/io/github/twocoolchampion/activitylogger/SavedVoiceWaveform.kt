package io.github.twocoolchampion.activitylogger

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/** Decode locally so a quick preview can show the whole take before it has played. */
internal suspend fun savedVoiceWaveform(file: File, durationMillis: Long): List<Float> =
    withContext(Dispatchers.IO) {
        val source = MediaExtractor()
        try {
            source.setDataSource(file.absolutePath)
            val track =
                (0 until source.trackCount).firstOrNull { index ->
                    source
                        .getTrackFormat(index)
                        .getString(MediaFormat.KEY_MIME)
                        ?.startsWith("audio/") == true
                } ?: return@withContext emptyList()
            val format = source.getTrackFormat(track)
            source.selectTrack(track)
            val start = source.sampleTime.coerceAtLeast(0)
            val duration =
                if (format.containsKey(MediaFormat.KEY_DURATION)) {
                    format.getLong(MediaFormat.KEY_DURATION)
                } else {
                    durationMillis * 1_000L
                }
            val peaks = VoicePeakBuckets(duration.coerceAtLeast(1L))
            val decoder =
                MediaCodec.createDecoderByType(checkNotNull(format.getString(MediaFormat.KEY_MIME)))
            try {
                decoder.configure(format, null, null, 0)
                decoder.start()
                var inputFinished = false
                var idlePolls = 0
                val info = MediaCodec.BufferInfo()
                var sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                var channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                var encoding = AudioFormat.ENCODING_PCM_16BIT
                while (idlePolls < 200) {
                    ensureActive()
                    if (!inputFinished) {
                        val index = decoder.dequeueInputBuffer(5_000)
                        if (index >= 0) {
                            val buffer =
                                checkNotNull(decoder.getInputBuffer(index)).apply { clear() }
                            val size = source.readSampleData(buffer, 0)
                            if (size < 0) {
                                decoder.queueInputBuffer(
                                    index,
                                    0,
                                    0,
                                    0,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM,
                                )
                                inputFinished = true
                            } else {
                                decoder.queueInputBuffer(index, 0, size, source.sampleTime, 0)
                                source.advance()
                            }
                        }
                    }
                    when (val index = decoder.dequeueOutputBuffer(info, 10_000)) {
                        MediaCodec.INFO_TRY_AGAIN_LATER -> idlePolls++
                        MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            val output = decoder.outputFormat
                            sampleRate = output.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                            channels = output.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                            if (output.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                                encoding = output.getInteger(MediaFormat.KEY_PCM_ENCODING)
                            }
                        }
                        else ->
                            if (index >= 0) {
                                idlePolls = 0
                                try {
                                    if (info.size > 0) {
                                        decoder.getOutputBuffer(index)?.let {
                                            val buffer =
                                                it.duplicate().order(ByteOrder.nativeOrder())
                                            buffer
                                                .position(info.offset)
                                                .limit(info.offset + info.size)
                                            peaks.addPcm(
                                                buffer,
                                                info.presentationTimeUs - start,
                                                sampleRate,
                                                channels,
                                                encoding,
                                            )
                                        }
                                    }
                                } finally {
                                    decoder.releaseOutputBuffer(index, false)
                                }
                                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
                            }
                    }
                }
                peaks.bars()
            } finally {
                decoder.release()
            }
        } finally {
            source.release()
        }
    }

internal class VoicePeakBuckets(
    private val durationUs: Long,
    bars: Int = VoiceWaveforms.BAR_COUNT,
) {
    private val peaks = FloatArray(bars)

    fun addPcm(buffer: ByteBuffer, startUs: Long, sampleRate: Int, channels: Int, encoding: Int) {
        val bytesPerSample =
            when (encoding) {
                AudioFormat.ENCODING_PCM_FLOAT -> 4
                AudioFormat.ENCODING_PCM_16BIT -> 2
                else -> return
            }
        if (sampleRate <= 0 || channels <= 0) return
        val frameBytes = bytesPerSample * channels
        var frame = 0L
        while (buffer.remaining() >= frameBytes) {
            var peak = 0f
            repeat(channels) {
                val amplitude =
                    if (bytesPerSample == 4) kotlin.math.abs(buffer.float)
                    else kotlin.math.abs(buffer.short.toInt()) / 32768f
                if (amplitude.isFinite()) peak = maxOf(peak, amplitude)
            }
            val timeUs = (startUs + frame * 1_000_000L / sampleRate).coerceIn(0, durationUs)
            val bar =
                (timeUs.toDouble() / durationUs * peaks.size).toInt().coerceAtMost(peaks.lastIndex)
            peaks[bar] = maxOf(peaks[bar], peak.coerceAtMost(1f))
            frame++
        }
    }

    fun bars(): List<Float> = peaks.map { kotlin.math.sqrt(it) }
}
