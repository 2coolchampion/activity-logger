package io.github.twocoolchampion.activitylogger

/** One observed content mutation. Offsets use Android's UTF-16 indexing. */
internal data class NoteChange(
    val sequence: Int,
    val groupId: Int,
    val atMillis: Long,
    val kind: String,
    val offset: Int,
    val removed: String,
    val inserted: String,
    val gapMillis: Long?,
) {
    companion object {
        fun baseline(text: String, savedAtMillis: Long) =
            NoteChange(1, 1, savedAtMillis, "baseline", 0, "", text, null)
    }
}

internal data class TextDelta(val offset: Int, val removed: String, val inserted: String) {
    val kind: String get() = when {
        removed.isEmpty() -> "insert"
        inserted.isEmpty() -> "delete"
        else -> "replace"
    }

    companion object {
        fun between(before: String, after: String, offsetHint: Int?, removedCount: Int?): TextDelta {
            require(before != after)
            if (offsetHint != null && removedCount != null && offsetHint in 0..before.length &&
                removedCount in 0..before.length - offsetHint
            ) {
                val oldEnd = offsetHint + removedCount
                val newEnd = after.length - (before.length - oldEnd)
                if (newEnd in offsetHint..after.length &&
                    !before.splitsPair(offsetHint) && !before.splitsPair(oldEnd) &&
                    !after.splitsPair(offsetHint) && !after.splitsPair(newEnd) &&
                    before.regionMatches(0, after, 0, offsetHint) &&
                    before.regionMatches(oldEnd, after, newEnd, before.length - oldEnd)
                ) {
                    return TextDelta(offsetHint, before.substring(offsetHint, oldEnd), after.substring(offsetHint, newEnd))
                }
            }
            val shorter = minOf(before.length, after.length)
            var start = 0
            // A native edit offset disambiguates edits within a run of identical characters.
            val limit = offsetHint?.takeIf { it in 0..shorter } ?: shorter
            while (start < limit && before[start] == after[start]) start++
            if (before.splitsPair(start) || after.splitsPair(start)) start--
            var tail = 0
            while (tail < shorter - start && before[before.lastIndex - tail] == after[after.lastIndex - tail]) tail++
            if (before.splitsPair(before.length - tail) || after.splitsPair(after.length - tail)) tail--
            return TextDelta(start, before.substring(start, before.length - tail), after.substring(start, after.length - tail))
        }

        private fun String.splitsPair(index: Int) = index > 0 && index < length &&
            this[index - 1].isHighSurrogate() && this[index].isLowSurrogate()
    }
}
