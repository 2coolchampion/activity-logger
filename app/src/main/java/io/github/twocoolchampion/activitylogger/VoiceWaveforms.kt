package io.github.twocoolchampion.activitylogger

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Waveforms are small, disposable derivatives of the original recordings. */
internal class VoiceWaveforms(
    private val directory: File,
    private val decode: suspend (File, Long) -> List<Float> = ::savedVoiceWaveform,
) {
    private data class Source(val length: Long, val modified: Long)

    private val decodeLock = Mutex()
    private val memory = LinkedHashMap<File, List<Float>>(16, 0.75f, true)

    fun cached(file: File): List<Float>? = synchronized(memory) { memory[file] }

    suspend fun load(file: File, durationMillis: Long): List<Float> {
        cached(file)?.let {
            return it
        }
        return withContext(Dispatchers.IO) {
            // Only one background waveform decoder competes with the player.
            decodeLock.withLock {
                cached(file)?.let {
                    return@withLock it
                }
                val source = file.source()
                if (source.length <= 0) return@withLock emptyList()
                val saved = read(file, source)
                if (saved != null) {
                    return@withLock if (remember(file, saved, source)) saved else emptyList()
                }
                val peaks =
                    try {
                        decode(file, durationMillis)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: IOException) {
                        emptyList()
                    } catch (_: IllegalArgumentException) {
                        emptyList()
                    } catch (_: IllegalStateException) {
                        emptyList()
                    }
                if (file.source() != source) return@withLock emptyList()
                cached(file)?.let {
                    return@withLock it
                }
                save(file, peaks)
                peaks
            }
        }
    }

    /** Called by the recording worker after the take has been committed. */
    fun save(file: File, peaks: List<Float>) {
        if (peaks.size != BAR_COUNT) return
        val source = file.source()
        if (source.length <= 0 || !remember(file, peaks, source)) return
        try {
            if (!directory.isDirectory && !directory.mkdirs()) return
            val temporary = File.createTempFile("wave-", ".tmp", directory)
            try {
                DataOutputStream(temporary.outputStream().buffered()).use { output ->
                    output.writeLong(source.length)
                    output.writeLong(source.modified)
                    peaks.forEach(output::writeFloat)
                }
                if (file.source() == source) temporary.renameTo(sidecar(file))
            } finally {
                temporary.delete()
            }
        } catch (_: IOException) {
            // Playback can still use the in-memory waveform if the cache directory is unavailable.
        }
    }

    fun remove(file: File) {
        synchronized(memory) { memory.remove(file) }
        sidecar(file).delete()
    }

    private fun remember(file: File, peaks: List<Float>, source: Source): Boolean =
        synchronized(memory) {
            if (file.source() != source) return false
            memory[file] = peaks
            if (memory.size > 96) {
                val oldest = memory.entries.iterator()
                oldest.next()
                oldest.remove()
            }
            true
        }

    private fun read(file: File, source: Source): List<Float>? {
        return try {
            DataInputStream(sidecar(file).inputStream().buffered()).use { input ->
                if (input.readLong() != source.length || input.readLong() != source.modified)
                    return null
                List(BAR_COUNT) { input.readFloat() }
                    .takeIf { peaks -> peaks.all { it.isFinite() && it in 0f..1f } }
            }
        } catch (_: IOException) {
            null
        }
    }

    private fun File.source() = Source(length(), lastModified())

    private fun sidecar(file: File) = File(directory, "${file.name}.waveform")

    companion object {
        const val BAR_COUNT = 84
    }
}
