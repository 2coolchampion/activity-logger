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
    val authorLabel: String? = null,
    val authorClient: String? = null,
    val authorConnection: String? = null,
) {
    companion object {
        fun baseline(text: String, savedAtMillis: Long) =
            NoteChange(1, 1, savedAtMillis, "baseline", 0, "", text, null)
    }
}

internal fun noteChangeAuthorBadge(
    authorLabel: String?,
    authorClient: String?,
    created: Boolean = false,
): String? {
    val author =
        authorLabel?.takeIf { it.isNotBlank() }
            ?: authorClient?.takeIf { it.isNotBlank() }
            ?: return null
    val verb = if (created) "Created" else "Edited"
    return "$verb by $author"
}

internal fun NoteChange.authorBadge(): String? =
    noteChangeAuthorBadge(authorLabel, authorClient, created = sequence == 1)

internal data class TextDelta(val offset: Int, val removed: String, val inserted: String) {
    val kind: String
        get() =
            when {
                removed.isEmpty() -> "insert"
                inserted.isEmpty() -> "delete"
                else -> "replace"
            }

    companion object {
        fun between(
            before: String,
            after: String,
            offsetHint: Int?,
            removedCount: Int?,
        ): TextDelta {
            require(before != after)
            var start = 0
            var beforeEnd = before.length
            var afterEnd = after.length
            if (
                offsetHint != null &&
                    removedCount != null &&
                    offsetHint in 0..before.length &&
                    removedCount in 0..before.length - offsetHint
            ) {
                val oldEnd = offsetHint + removedCount
                val newEnd = after.length - (before.length - oldEnd)
                if (
                    newEnd in offsetHint..after.length &&
                        !before.splitsPair(offsetHint) &&
                        !before.splitsPair(oldEnd) &&
                        !after.splitsPair(offsetHint) &&
                        !after.splitsPair(newEnd) &&
                        before.regionMatches(0, after, 0, offsetHint) &&
                        before.regionMatches(oldEnd, after, newEnd, before.length - oldEnd)
                ) {
                    // Constrain the diff to the actual edit, even amid identical letters.
                    start = offsetHint
                    beforeEnd = oldEnd
                    afterEnd = newEnd
                }
            }
            // Keyboards often replace the whole composing word for a single new letter.
            while (start < beforeEnd && start < afterEnd && before[start] == after[start]) start++
            if (before.splitsPair(start) || after.splitsPair(start)) start--
            while (
                beforeEnd > start &&
                    afterEnd > start &&
                    before[beforeEnd - 1] == after[afterEnd - 1]
            ) {
                beforeEnd--
                afterEnd--
            }
            if (before.splitsPair(beforeEnd) || after.splitsPair(afterEnd)) {
                beforeEnd++
                afterEnd++
            }
            return TextDelta(
                start,
                before.substring(start, beforeEnd),
                after.substring(start, afterEnd),
            )
        }

        private fun String.splitsPair(index: Int) =
            index > 0 &&
                index < length &&
                this[index - 1].isHighSurrogate() &&
                this[index].isLowSurrogate()
    }
}

internal fun NoteChange.applyTo(content: StringBuilder, reverse: Boolean = false) {
    val expected = if (reverse) inserted else removed
    val replacement = if (reverse) removed else inserted
    require(
        offset in 0..content.length &&
            expected.length <= content.length - offset &&
            content.isBoundary(offset) &&
            content.isBoundary(offset + expected.length) &&
            expected.indices.all { expected[it] == content[offset + it] }
    ) {
        "A note edit does not match the text it changes."
    }
    content.replace(offset, offset + expected.length, replacement)
}

private fun StringBuilder.isBoundary(offset: Int): Boolean =
    offset == 0 ||
        offset == length ||
        !(this[offset - 1].isHighSurrogate() && this[offset].isLowSurrogate())
