package io.github.twocoolchampion.activitylogger

import android.media.AudioFormat
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Test

class VoicePeakBucketsTest {
    @Test
    fun `decoded peaks appear at their timestamps and use the louder channel`() {
        val peaks = VoicePeakBuckets(durationUs = 1_000_000, bars = 4)
        val frameBytes =
            ByteBuffer.allocate(8)
                .order(ByteOrder.nativeOrder())
                .putShort(0)
                .putShort(16_384)
                .putShort(Short.MIN_VALUE)
                .putShort(0)
        frameBytes.flip()

        peaks.addPcm(
            frameBytes,
            startUs = 250_000,
            sampleRate = 4,
            channels = 2,
            encoding = AudioFormat.ENCODING_PCM_16BIT,
        )

        val bars = peaks.bars()
        assertEquals(0f, bars[0], 0.001f)
        assertEquals(0.7071f, bars[1], 0.001f)
        assertEquals(1f, bars[2], 0.001f)
        assertEquals(0f, bars[3], 0.001f)
    }
}
