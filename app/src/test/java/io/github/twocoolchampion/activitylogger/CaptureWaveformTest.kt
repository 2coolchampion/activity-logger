package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptureWaveformTest {
    @Test
    fun `long waveform keeps the early peak and aligns later peaks to the full recording`() {
        val waveform = CaptureWaveform()
        waveform.add(0, 0.5f)
        waveform.add(310_000, 1f)
        waveform.add(590_000, 0.8f)

        val peaks = waveform.snapshot(600_000, bars = 10)

        assertEquals(0.5f, peaks[0], 0.001f)
        assertEquals(1f, peaks[5], 0.001f)
        assertEquals(0.8f, peaks[9], 0.001f)
        assertTrue(peaks.subList(1, 5).all { it == 0f })
    }
}
