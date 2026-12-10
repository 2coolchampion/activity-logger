package io.github.twocoolchampion.activitylogger

/** Presents changes in capture order even if the phone's wall clock moved backwards. */
internal class NoteReplay(private val changes: List<NoteChange>) {
    private val positions = LongArray(changes.size)
    private val content = StringBuilder()
    private var applied = 0

    init {
        require(changes.isNotEmpty())
        positions[0] = if (changes.first().kind == "baseline") 0 else 300
        for (index in 1 until changes.size) {
            val gap = changes[index].atMillis - changes[index - 1].atMillis
            positions[index] = positions[index - 1] + gap.coerceIn(55, 1_200)
        }
    }

    val durationMillis: Long
        get() = positions.last()

    val nextPosition: Long?
        get() = positions.getOrNull(applied)

    val previousPosition: Long
        get() = positions.getOrNull(applied - 2) ?: 0

    fun seek(positionMillis: Long): NoteReplayFrame {
        val index = positions.binarySearch(positionMillis)
        val target = if (index >= 0) index + 1 else -index - 1
        while (applied < target) {
            changes[applied].applyTo(content)
            applied++
        }
        while (applied > target) {
            changes[applied - 1].applyTo(content, reverse = true)
            applied--
        }
        return NoteReplayFrame(content.toString(), changes.getOrNull(applied - 1))
    }
}

internal data class NoteReplayFrame(val text: String, val change: NoteChange?)
