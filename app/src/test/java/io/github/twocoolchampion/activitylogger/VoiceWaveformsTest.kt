package io.github.twocoolchampion.activitylogger

import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VoiceWaveformsTest {
    @get:Rule val files = TemporaryFolder()

    private val peaks = List(VoiceWaveforms.BAR_COUNT) { it.toFloat() / VoiceWaveforms.BAR_COUNT }

    @Test
    fun capturedWaveformIsAvailableImmediatelyAndCanBeReadAfterRestart() = runBlocking {
        val recording = files.newFile("capture.m4a").apply { writeText("recording") }
        val directory = files.newFolder("cache")
        val cache = VoiceWaveforms(directory) { _, _ -> error("Unexpected audio decode") }

        cache.save(recording, peaks)

        assertEquals(peaks, cache.cached(recording))
        val restarted = VoiceWaveforms(directory) { _, _ -> error("Expected disk cache") }
        assertEquals(peaks, restarted.load(recording, 1200))
    }

    @Test
    fun oldRecordingIsDecodedOnceAndChangedSourceForcesANewWaveform() = runBlocking {
        val recording = files.newFile("older.m4a").apply { writeText("first") }
        val directory = files.newFolder("cache")
        var decodes = 0
        fun cache() = VoiceWaveforms(directory) { _, _ -> peaks.also { decodes++ } }

        val warmed = cache()
        assertEquals(peaks, warmed.load(recording, 800))
        assertEquals(peaks, warmed.cached(recording))
        assertEquals(peaks, cache().load(recording, 800))
        assertEquals(1, decodes)

        recording.writeText("different length")
        assertEquals(peaks, cache().load(recording, 800))
        assertEquals(2, decodes)
    }

    @Test
    fun removingARecordingEvictsItsWaveformFromMemoryAndDisk() = runBlocking {
        val recording = files.newFile("remove.m4a").apply { writeText("recording") }
        val directory = files.newFolder("cache")
        val cache = VoiceWaveforms(directory) { _, _ -> error("Unexpected audio decode") }
        cache.save(recording, peaks)

        recording.delete()
        cache.remove(recording)

        assertNull(cache.cached(recording))
        assertEquals(emptyList<File>(), directory.listFiles().orEmpty().toList())
        assertEquals(emptyList<Float>(), cache.load(recording, 900))
    }
}
