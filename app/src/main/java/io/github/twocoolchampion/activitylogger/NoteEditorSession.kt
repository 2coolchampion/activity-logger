package io.github.twocoolchampion.activitylogger

import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Owns the open document and its write completions across Activity recreation. */
internal class NoteEditorSession(
    private val history: VoiceHistory,
    private val autosave: NoteAutosave,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
) {
    val editor = MutableStateFlow<NoteEditor?>(null)
    val saving = MutableStateFlow(false)
    val notice = MutableStateFlow<ScreenNotice?>(null)
    private var lastWrite: Deferred<NoteSaveResult>? = null
    private var editedDraft = false
    var opening = false

    init {
        scope.launch {
            combine(history.feedVersion, editor) { _, snapshot -> snapshot }
                .collectLatest { snapshot ->
                    if (
                        snapshot?.observed != null &&
                            !snapshot.dirty &&
                            lastWrite == null &&
                            !saving.value
                    ) {
                        val current =
                            try {
                                withContext(Dispatchers.IO) { history.getNote(snapshot.id) }
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (error: Exception) {
                                Log.w("NoteEditor", "Could not refresh the open note", error)
                                return@collectLatest
                            }
                        if (
                            editor.value === snapshot &&
                                lastWrite == null &&
                                !saving.value &&
                                current != null &&
                                current.trashedAtMillis == null &&
                                (NoteBaseline(current) != snapshot.observed ||
                                    current.draft != snapshot.draft)
                        ) {
                            editor.value = NoteEditor.from(current)
                        }
                    }
                }
        }
    }

    fun open(document: NoteEditor) {
        notice.value = null
        editedDraft = false
        editor.value = document
    }

    fun change(
        displayed: NoteEditor,
        text: String,
        formatJson: String,
        offset: Int?,
        removedCount: Int?,
    ) {
        val current = editor.value ?: return
        if (saving.value || displayed.id != current.id) return
        val sameBinding = displayed.binding === current.binding
        val source = if (sameBinding) current else displayed
        if (text == source.text && formatJson == source.formatJson) return
        if (text.toByteArray().size > MAX_NOTE_UTF8_BYTES) {
            notice.value = ScreenNotice("This note has reached its 512 KB size limit.")
            return
        }
        val updated =
            source.copy(
                text = text,
                formatJson = formatJson,
                editedAtMillis =
                    if (text != source.text) System.currentTimeMillis() else source.editedAtMillis,
                editOffset = offset,
                editRemovedCount = removedCount,
            )
        val write = autosave.submit(updated, lastWrite.takeIf { sameBinding })
        lastWrite = write
        editor.value = updated
        notice.value = null
        scope.launch {
            val result = write.await()
            if (lastWrite !== write) return@launch
            lastWrite = null
            applyResult(updated, result)
        }
    }

    suspend fun loadHistory(id: String): List<NoteChange> {
        lastWrite?.await()?.failure?.let { throw it }
        return withContext(Dispatchers.IO) { history.noteChanges(id) }
    }

    fun finish(): Deferred<TextLog?>? {
        val current = editor.value ?: return null
        if (saving.value) return null
        if (lastWrite == null && !current.dirty && !editedDraft) {
            close()
            return null
        }

        saving.value = true
        val write = autosave.finish(current, lastWrite, editedDraft)
        lastWrite = write
        return scope.async {
            try {
                val result = write.await()
                lastWrite = null
                if (result.recovered || result.failure != null) {
                    applyResult(current, result)
                    return@async null
                }
                close()
                result.note?.takeIf { current.draft && !it.draft }
            } finally {
                saving.value = false
            }
        }
    }

    private fun applyResult(document: NoteEditor, result: NoteSaveResult) {
        val saved = result.note
        if (saved != null) {
            val target = if (saved.id == document.id) document else NoteEditor.from(saved)
            editor.value =
                target.copy(
                    observed = NoteBaseline(saved),
                    draft = saved.draft,
                    text = document.text,
                    formatJson = document.formatJson,
                )
            editedDraft = saved.draft && !result.recovered
        }
        notice.value =
            when {
                result.failure != null ->
                    ScreenNotice("Couldn’t save this edit. Your note is still open.")
                result.recovered ->
                    ScreenNotice(
                        "This note changed while it was open. Your edit was saved as a separate draft."
                    )
                else -> null
            }
    }

    private fun close() {
        editor.value = null
        notice.value = null
        editedDraft = false
    }
}
