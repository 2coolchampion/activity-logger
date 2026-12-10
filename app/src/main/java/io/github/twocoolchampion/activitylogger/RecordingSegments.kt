package io.github.twocoolchampion.activitylogger

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer

/** Each pause closes a playable segment. The completed track contains only captured audio. */
internal class RecordingSegments(private val output: File) {
    val directory = File(output.parentFile, "${output.name}.segments")

    fun next(): File {
        check(directory.isDirectory || directory.mkdirs()) { "Could not open recording storage." }
        val nextIndex = (parts().lastOrNull()?.nameWithoutExtension?.toIntOrNull() ?: 0) + 1
        return File(directory, "$nextIndex.m4a")
    }

    fun assemble(): Boolean {
        val parts = parts().filter(::playable)
        if (parts.isEmpty()) return output.isFile
        val assembled = File(directory, "assembled.tmp")
        try {
            if (parts.size == 1) {
                parts.single().copyTo(assembled, overwrite = true)
            } else {
                concatenate(parts, assembled)
            }
            RandomAccessFile(assembled, "rw").use { it.fd.sync() }
            check(playable(assembled) && assembled.renameTo(output)) {
                "Could not assemble the saved recording."
            }
            return true
        } finally {
            assembled.delete()
        }
    }

    fun hasRetainedData(): Boolean {
        if (output.exists() && (!output.isFile || output.length() != 0L)) return true
        if (!directory.exists()) return false
        // Treat unreadable paths and unfamiliar file layouts as potentially recoverable.
        return directory.listFiles()?.any { !it.isFile || it.length() != 0L } ?: true
    }

    fun cleanUp(): Boolean = directory.deleteRecursively()

    private fun parts(): List<File> =
        directory
            .listFiles()
            .orEmpty()
            .filter { it.extension == "m4a" && it.nameWithoutExtension.toIntOrNull() != null }
            .sortedBy { it.nameWithoutExtension.toInt() }

    private fun audioTrack(extractor: MediaExtractor): Int =
        (0 until extractor.trackCount).firstOrNull {
            extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") ==
                true
        } ?: -1

    private fun playable(file: File): Boolean {
        if (!file.isFile || file.length() == 0L) return false
        val extractor = MediaExtractor()
        return try {
            extractor.setDataSource(file.absolutePath)
            val track = audioTrack(extractor)
            if (track < 0) false
            else {
                extractor.selectTrack(track)
                extractor.sampleTime >= 0
            }
        } catch (_: IllegalArgumentException) {
            false
        } catch (_: IOException) {
            false
        } finally {
            extractor.release()
        }
    }

    private fun concatenate(parts: List<File>, destination: File) {
        var muxer: MediaMuxer? = null
        var outputTrack = -1
        var nextSampleTime = 0L
        var sampleDuration = 0L
        val buffer = ByteBuffer.allocateDirect(256 * 1024)
        val info = MediaCodec.BufferInfo()
        try {
            for (part in parts) {
                val extractor = MediaExtractor()
                try {
                    extractor.setDataSource(part.absolutePath)
                    val track = audioTrack(extractor)
                    check(track >= 0) { "Missing recording audio track." }
                    if (muxer == null) {
                        val format = extractor.getTrackFormat(track)
                        sampleDuration =
                            1_024_000_000L / format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        muxer =
                            MediaMuxer(
                                destination.absolutePath,
                                MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4,
                            )
                        outputTrack = muxer.addTrack(format)
                        muxer.start()
                    }
                    extractor.selectTrack(track)
                    val start = extractor.sampleTime
                    val offset = nextSampleTime
                    while (true) {
                        buffer.clear()
                        val read = extractor.readSampleData(buffer, 0)
                        if (read <= 0) break
                        val presentation =
                            (offset + extractor.sampleTime - start).coerceAtLeast(nextSampleTime)
                        info.set(0, read, presentation, MediaCodec.BUFFER_FLAG_KEY_FRAME)
                        muxer.writeSampleData(outputTrack, buffer, info)
                        nextSampleTime = presentation + sampleDuration
                        if (!extractor.advance()) break
                    }
                } finally {
                    extractor.release()
                }
            }
            checkNotNull(muxer).stop()
        } finally {
            muxer?.release()
        }
    }
}
