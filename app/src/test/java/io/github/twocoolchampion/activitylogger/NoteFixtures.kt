package io.github.twocoolchampion.activitylogger

/**
 * Observe the prior row for fixtures that construct a sequence of saves without an editor session.
 */
internal fun VoiceHistory.saveFixtureNote(
    editor: NoteEditor,
    done: Boolean,
    atMillis: Long = editor.editedAtMillis ?: System.currentTimeMillis(),
    burstGapMillis: Long = burstGapMillis(),
): Boolean {
    val prior = getNote(editor.id)
    if (prior?.trashedAtMillis != null) return false
    val observed = editor.copy(observed = prior?.let(::NoteBaseline))
    val result = saveNote(observed, publishDraft = done, atMillis, burstGapMillis)
    check(!result.recovered)
    return result.note != null || prior != null
}
