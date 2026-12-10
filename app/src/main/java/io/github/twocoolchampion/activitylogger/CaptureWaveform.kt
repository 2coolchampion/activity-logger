package io.github.twocoolchampion.activitylogger

/** Peak buckets are coalesced as a take grows so a long recording keeps its full timeline. */
internal class CaptureWaveform {
    private var intervalMillis = 70L
    private val peaks = mutableListOf<Float>()

    fun add(elapsedMillis: Long, level: Float) {
        while (elapsedMillis / intervalMillis >= 2_048) {
            val reduced = peaks.chunked(2) { it.max() }
            peaks.clear()
            peaks.addAll(reduced)
            intervalMillis *= 2
        }
        val index = (elapsedMillis / intervalMillis).toInt()
        while (peaks.size <= index) peaks.add(0f)
        peaks[index] = maxOf(peaks[index], level.coerceIn(0f, 1f))
    }

    fun snapshot(durationMillis: Long, bars: Int = VoiceWaveforms.BAR_COUNT): List<Float> {
        val duration = durationMillis.coerceAtLeast(1L)
        val result = FloatArray(bars)
        peaks.forEachIndexed { index, peak ->
            val target =
                ((index * intervalMillis * bars) / duration).toInt().coerceIn(result.indices)
            result[target] = maxOf(result[target], peak)
        }
        return result.toList()
    }
}
