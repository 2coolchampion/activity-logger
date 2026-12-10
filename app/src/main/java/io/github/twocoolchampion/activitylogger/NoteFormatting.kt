package io.github.twocoolchampion.activitylogger

import org.json.JSONArray

internal enum class NoteStyle(val wire: String, val label: String) {
    H1("h1", "Heading 1"),
    H2("h2", "Heading 2"),
    BOLD("b", "Bold"),
    ITALIC("i", "Italic"),
    UNDERLINE("u", "Underline"),
    STRIKE("s", "Strikethrough");

    val heading
        get() = this == H1 || this == H2
}

/** Half-open offsets into the same UTF-16 string used by Android's selection and input APIs. */
internal data class StyleRun(val style: NoteStyle, val start: Int, val end: Int)

internal object NoteFormatting {
    fun validate(json: String, text: String) {
        decode(json, text)
    }

    fun decode(json: String, text: String): List<StyleRun> {
        if (json.isEmpty()) return emptyList()
        val array = JSONArray(json)
        return List(array.length()) { index ->
                val row = array.getJSONArray(index)
                require(row.length() == 3)
                val style = NoteStyle.entries.first { it.wire == row.getString(0) }
                val start = row.get(1)
                val end = row.get(2)
                require(
                    start is Int && end is Int && start >= 0 && start < end && end <= text.length
                )
                StyleRun(style, start, end)
            }
            .let(::normalize)
    }

    fun encode(runs: List<StyleRun>): String {
        if (runs.isEmpty()) return ""
        return JSONArray()
            .apply {
                runs.forEach { put(JSONArray().put(it.style.wire).put(it.start).put(it.end)) }
            }
            .toString()
    }

    fun normalize(input: List<StyleRun>): List<StyleRun> {
        val result = mutableListOf<StyleRun>()
        input.sortedWith(compareBy({ it.style.ordinal }, { it.start })).forEach { run ->
            if (run.end > run.start) {
                val prior = result.lastOrNull()
                if (prior?.style == run.style && prior.end >= run.start) {
                    result[result.lastIndex] = prior.copy(end = maxOf(run.end, prior.end))
                } else result.add(run)
            }
        }
        return result
    }

    fun replace(
        runs: List<StyleRun>,
        start: Int,
        before: Int,
        count: Int,
        insertedStyles: Set<NoteStyle>,
    ): List<StyleRun> {
        if (runs.isEmpty() && insertedStyles.isEmpty()) return emptyList()
        val end = start + before
        val delta = count - before
        return normalize(
            buildList {
                for (run in runs) {
                    if (run.start < start) add(run.copy(end = minOf(start, run.end)))
                    if (run.end > end)
                        add(run.copy(start = maxOf(end, run.start) + delta, end = run.end + delta))
                }
                for (style in insertedStyles) add(StyleRun(style, start, start + count))
            }
        )
    }

    fun set(
        runs: List<StyleRun>,
        styles: Set<NoteStyle>,
        start: Int,
        end: Int,
        apply: NoteStyle?,
    ): List<StyleRun> =
        normalize(
            buildList {
                for (run in runs) {
                    if (run.style !in styles || run.end <= start || run.start >= end) {
                        add(run)
                    } else {
                        if (run.start < start) add(run.copy(end = start))
                        if (run.end > end) add(run.copy(start = end))
                    }
                }
                if (apply != null) add(StyleRun(apply, start, end))
            }
        )
}
