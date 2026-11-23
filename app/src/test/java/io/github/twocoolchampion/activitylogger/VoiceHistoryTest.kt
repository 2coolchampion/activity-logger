package io.github.twocoolchampion.activitylogger

import android.media.MediaFormat
import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowMediaExtractor
import org.robolectric.shadows.util.DataSource

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class VoiceHistoryTest {
    private val history = VoiceHistory.get(RuntimeEnvironment.getApplication())
    private val sample = byteArrayOf(12, 34, 56)

    @Test
    fun `only completed voice logs appear in history`() {
        val file = history.begin("voice-1")
        writeAudioSample(file)
        assertTrue(history.voiceSnapshot().isEmpty())

        assertTrue(history.finish("voice-1", interrupted = false))

        val saved = history.voiceSnapshot().single()
        assertEquals("voice-1", saved.id)
        assertEquals(2_500L, saved.durationMillis)
        assertFalse(saved.interrupted)
        assertArrayEquals(sample, file.readBytes())
    }

    @Test
    fun `unreadable audio is retained without showing a successful save`() {
        val file = history.begin("invalid")
        file.writeBytes(sample)

        assertFalse(history.finish("invalid", interrupted = true))

        assertTrue(history.voiceSnapshot().isEmpty())
        assertArrayEquals(sample, file.readBytes())
    }

    @Test
    fun `trash restore retains timestamp and audio and rejects an expired log`() {
        val file = history.begin("voice-1")
        writeAudioSample(file)
        assertTrue(history.finish("voice-1", interrupted = false))
        val original = history.voiceSnapshot().single()
        val deletedAt = 1_800_000_000_000L

        history.moveToTrash(original.id, deletedAt)
        assertEquals(deletedAt, history.voiceSnapshot().single().trashedAtMillis)
        history.restore(original.id, deletedAt + 86_399_999L)

        assertEquals(original, history.voiceSnapshot().single())
        assertArrayEquals(sample, file.readBytes())

        history.moveToTrash(original.id, deletedAt)
        history.restore(original.id, deletedAt + 86_400_000L)

        assertEquals(deletedAt, history.voiceSnapshot().single().trashedAtMillis)
        assertArrayEquals(sample, file.readBytes())
    }

    @Test
    fun `readable interrupted audio appears with its interruption status`() {
        val file = history.begin("interrupted")
        writeAudioSample(file)

        assertTrue(history.finish("interrupted", interrupted = true))

        val entry = history.voiceSnapshot().single()
        assertTrue(entry.interrupted)
        assertNull(entry.trashedAtMillis)
        assertArrayEquals(sample, file.readBytes())
    }

    @Test
    fun `restart recovers a playable pending log and retains an unreadable file`() {
        val playable = history.begin("pending")
        writeAudioSample(playable)
        val unreadable = history.begin("unfinished")
        unreadable.writeBytes(sample)

        val reopened = VoiceHistory(RuntimeEnvironment.getApplication())
        reopened.open()

        val recovered = reopened.voiceSnapshot().single()
        assertEquals("pending", recovered.id)
        assertTrue(recovered.interrupted)
        assertArrayEquals(sample, playable.readBytes())
        assertArrayEquals(sample, unreadable.readBytes())
    }

    @Test
    fun `discard removes pending audio and stale discard cannot touch a saved log`() {
        val saved = history.begin("saved")
        writeAudioSample(saved)
        assertTrue(history.finish("saved", interrupted = false))
        val pending = history.begin("pending")
        writeAudioSample(pending)
        val segment = RecordingSegments(pending).next().apply { writeBytes(sample) }

        history.discardPending("pending")
        history.discardPending("saved")
        val reopened = VoiceHistory(RuntimeEnvironment.getApplication()).apply { open() }

        assertEquals(listOf("saved"), reopened.voiceSnapshot().map { it.id })
        assertFalse(pending.exists())
        assertFalse(segment.exists())
        assertArrayEquals(sample, saved.readBytes())
    }

    @Test
    fun `permanent deletion removes trashed audio bytes and preserves other recordings`() {
        val removed = history.begin("removed")
        val retained = history.begin("retained")
        writeAudioSample(removed)
        writeAudioSample(retained)
        assertTrue(history.finish("removed", interrupted = false))
        assertTrue(history.finish("retained", interrupted = false))
        history.moveToTrash("removed", 1_800_000_000_000L)

        history.deletePermanently(setOf("removed", "retained"))

        assertEquals(listOf("retained"), history.voiceSnapshot().map { it.id })
        assertFalse(removed.exists())
        assertArrayEquals(sample, retained.readBytes())
    }

    private fun writeAudioSample(file: File) {
        file.writeBytes(sample)
        // The shadow supplies media metadata. These tests exercise the real SQLite and file writes.
        val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, 44_100, 1)
        format.setLong(MediaFormat.KEY_DURATION, 2_500_000L)
        ShadowMediaExtractor.addTrack(DataSource.toDataSource(file.absolutePath), format, sample)
    }
}
