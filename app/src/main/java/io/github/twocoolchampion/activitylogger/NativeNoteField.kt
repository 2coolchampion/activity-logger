package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.graphics.Typeface
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.Spanned
import android.text.TextPaint
import android.text.TextWatcher
import android.text.style.MetricAffectingSpan
import android.view.Gravity
import android.view.inputmethod.EditorInfo
import android.widget.EditText

/**
 * Keep the Editable, its composing spans, and the native selection handles alive between
 * recompositions.
 */
internal class NativeNoteField(context: Context) : EditText(context) {
    var onDocumentChange: (String, String, Int?, Int?) -> Unit = { _, _, _, _ -> }
    var onStyleSelection: (Set<NoteStyle>) -> Unit = {}
    var onLimitReached: () -> Unit = {}
    private var runs = emptyList<StyleRun>()
    var formatJson = ""
        private set

    private var typingStyles: Set<NoteStyle>? = null
    private var mutating = false
    private var binding = false
    private var rejectedInput = false
    private var appliedStyles = emptySet<NoteStyle>()
    private var editStart = 0
    private var oldCount = 0
    private var replacedText: String? = null

    init {
        inputType =
            InputType.TYPE_CLASS_TEXT or
                InputType.TYPE_TEXT_FLAG_MULTI_LINE or
                InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_ACTION_NONE
        gravity = Gravity.TOP or Gravity.START
        background = null
        textSize = 18f
        val density = resources.displayMetrics.density
        setPadding(
            (10 * density).toInt(),
            (6 * density).toInt(),
            (10 * density).toInt(),
            (12 * density).toInt(),
        )
        isVerticalScrollBarEnabled = true
        setHorizontallyScrolling(false)
        contentDescription = "Note content"
        // The journal restores note content. Saving large Editables again in the activity Bundle
        // can exceed Binder limits.
        isSaveEnabled = false
        filters =
            arrayOf(
                InputFilter { source, start, end, dest, dstart, dend ->
                    rejectedInput = false
                    val length = dest.length.toLong() - (dend - dstart) + (end - start)
                    if (binding || start == end || length * 3L <= MAX_NOTE_UTF8_BYTES) {
                        null
                    } else {
                        val bytes =
                            if (length > MAX_NOTE_UTF8_BYTES) length
                            else {
                                (dest.substring(0, dstart) +
                                        source.subSequence(start, end) +
                                        dest.substring(dend))
                                    .toByteArray()
                                    .size
                                    .toLong()
                            }
                        if (bytes <= MAX_NOTE_UTF8_BYTES) null
                        else {
                            rejectedInput = true
                            onLimitReached()
                            dest.subSequence(dstart, dend)
                        }
                    }
                }
            )
        addTextChangedListener(
            object : TextWatcher {
                override fun beforeTextChanged(
                    s: CharSequence,
                    start: Int,
                    count: Int,
                    after: Int,
                ) {
                    if (binding || rejectedInput) return
                    mutating = true
                    appliedStyles = typingStyles ?: characterStylesAt(start, count)
                    editStart = start
                    oldCount = count
                    replacedText =
                        if (count > 0 && after > 0 && runs.isNotEmpty())
                            s.substring(start, start + count)
                        else null
                }

                override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {
                    if (binding || rejectedInput) return
                    val oldPart = replacedText
                    if (oldPart == null) {
                        runs = NoteFormatting.replace(runs, start, before, count, appliedStyles)
                    } else {
                        // IMEs often replace the entire composing word to append just one letter.
                        val newPart = s.substring(start, start + count)
                        if (oldPart == newPart) return
                        val change = TextDelta.between(oldPart, newPart, null, null)
                        val at = start + change.offset
                        val styles = typingStyles ?: characterStylesAt(at, change.removed.length)
                        runs =
                            NoteFormatting.replace(
                                runs,
                                at,
                                change.removed.length,
                                change.inserted.length,
                                styles,
                            )
                    }
                    alignHeadings(s)
                }

                override fun afterTextChanged(s: Editable) {
                    if (binding || rejectedInput) return
                    paintRuns(s)
                    formatJson = NoteFormatting.encode(runs)
                    mutating = false
                    onStyleSelection(activeStyles())
                    onDocumentChange(s.toString(), formatJson, editStart, oldCount)
                }
            }
        )
    }

    fun bindDocument(words: String, format: String) {
        if (text.toString() == words && formatJson == format) return
        binding = true
        try {
            typingStyles = null
            runs = NoteFormatting.decode(format, words)
            if (text.toString() != words) {
                setText(words)
                setSelection(words.length)
            }
            formatJson = format
            paintRuns(text)
        } finally {
            binding = false
        }
        onStyleSelection(activeStyles())
    }

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
        super.onSelectionChanged(selStart, selEnd)
        // TextView can invoke this override while its superclass constructor is running.
        if (!mutating && !binding && initialized) {
            typingStyles = null
            onStyleSelection(activeStyles())
        }
    }

    private val initialized = true

    override fun onTextContextMenuItem(id: Int): Boolean =
        super.onTextContextMenuItem(
            if (id == android.R.id.paste) android.R.id.pasteAsPlainText else id
        )

    private fun characterStylesAt(start: Int, count: Int): Set<NoteStyle> {
        val previous = if (count > 0 || start == 0) start else start - 1
        val paragraph = if (start > 0 && text[start - 1] == '\n') start else previous
        return runs
            .filter {
                val index = if (it.style.heading) paragraph else previous
                index in it.start until it.end
            }
            .mapTo(mutableSetOf()) { it.style }
    }

    fun activeStyles(): Set<NoteStyle> {
        val start = minOf(selectionStart, selectionEnd).coerceAtLeast(0)
        val end = maxOf(selectionStart, selectionEnd).coerceAtLeast(0)
        if (start == end) return typingStyles ?: characterStylesAt(start, 0)
        return runs.filter { it.start <= start && end <= it.end }.mapTo(mutableSetOf()) { it.style }
    }

    /** null is the Normal paragraph style; it preserves inline emphasis. */
    fun applyStyle(style: NoteStyle?) {
        val start = minOf(selectionStart, selectionEnd).coerceAtLeast(0)
        val end = maxOf(selectionStart, selectionEnd).coerceAtLeast(0)
        val active = activeStyles()
        if (style == null || style.heading) {
            val lineStart = if (start == 0) 0 else text.lastIndexOf('\n', start - 1) + 1
            val lastCharacter = if (start < end) end - 1 else end
            val breakAt = text.indexOf('\n', lastCharacter)
            val lineEnd = if (breakAt >= 0) breakAt + 1 else text.length
            runs = NoteFormatting.set(runs, headings, lineStart, lineEnd, style)
            if (start == end)
                typingStyles = active.filterNot { it.heading }.toSet() + listOfNotNull(style)
        } else if (start == end) {
            typingStyles = if (style in active) active - style else active + style
        } else {
            runs =
                NoteFormatting.set(
                    runs,
                    setOf(style),
                    start,
                    end,
                    style.takeUnless { it in active },
                )
        }
        paintRuns(text)
        val previous = formatJson
        formatJson = NoteFormatting.encode(runs)
        onStyleSelection(activeStyles())
        if (formatJson != previous) onDocumentChange(text.toString(), formatJson, null, null)
    }

    private fun alignHeadings(s: CharSequence) {
        val styles = runs.filter { it.style.heading }.sortedBy { it.start }
        if (styles.isEmpty()) return
        val aligned = runs.filterNot { it.style.heading }.toMutableList()
        var runIndex = 0
        var line = 0
        while (line < s.length && runIndex < styles.size) {
            val next = s.indexOf('\n', line).let { if (it < 0) s.length else it + 1 }
            while (runIndex < styles.size && styles[runIndex].end <= line) runIndex++
            val run = styles.getOrNull(runIndex)
            // The first character determines the surviving paragraph style when two lines are
            // joined.
            if (run != null && run.start <= line && line < run.end)
                aligned.add(StyleRun(run.style, line, next))
            line = next
        }
        runs = NoteFormatting.normalize(aligned)
    }

    private fun paintRuns(buffer: Editable) {
        buffer.getSpans(0, buffer.length, NoteSpan::class.java).forEach(buffer::removeSpan)
        for (run in runs) buffer.setSpan(
            NoteSpan(run.style),
            run.start,
            run.end,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
    }

    private companion object {
        val headings = setOf(NoteStyle.H1, NoteStyle.H2)
    }
}

private class NoteSpan(private val kind: NoteStyle) : MetricAffectingSpan() {
    override fun updateDrawState(tp: TextPaint) = applyTo(tp)

    override fun updateMeasureState(tp: TextPaint) = applyTo(tp)

    private fun applyTo(paint: TextPaint) {
        when (kind) {
            NoteStyle.H1 -> {
                paint.textSize *= 1.55f
                makeStyle(paint, Typeface.BOLD)
            }
            NoteStyle.H2 -> {
                paint.textSize *= 1.25f
                makeStyle(paint, Typeface.BOLD)
            }
            NoteStyle.BOLD -> makeStyle(paint, Typeface.BOLD)
            NoteStyle.ITALIC -> makeStyle(paint, Typeface.ITALIC)
            NoteStyle.UNDERLINE -> paint.isUnderlineText = true
            NoteStyle.STRIKE -> paint.isStrikeThruText = true
        }
    }

    private fun makeStyle(paint: TextPaint, style: Int) {
        val combined = (paint.typeface?.style ?: Typeface.NORMAL) or style
        val resolved =
            when (combined) {
                Typeface.BOLD_ITALIC -> Typeface.BOLD_ITALIC
                Typeface.BOLD -> Typeface.BOLD
                Typeface.ITALIC -> Typeface.ITALIC
                else -> Typeface.NORMAL
            }
        paint.typeface = Typeface.create(paint.typeface, resolved)
    }
}
