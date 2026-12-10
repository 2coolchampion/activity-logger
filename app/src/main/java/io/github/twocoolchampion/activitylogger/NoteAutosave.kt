package io.github.twocoolchampion.activitylogger

import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch

internal data class NoteSaveResult(
    val note: TextLog? = null,
    val recovered: Boolean = false,
    val failure: Exception? = null,
)

/** Captured edits share one queue across navigation and Activity recreation. */
internal class NoteAutosave(
    private val history: VoiceHistory,
    private val burstGapMillis: () -> Long = history::burstGapMillis,
) {
    private data class Write(
        val editor: NoteEditor,
        val previous: Deferred<NoteSaveResult>?,
        val finish: Boolean,
        val editedDraft: Boolean,
        val atMillis: Long,
        val gapMillis: Long,
        val completion: CompletableDeferred<NoteSaveResult>,
    )

    private val writes = Channel<Write>(Channel.UNLIMITED)
    private val worker =
        CoroutineScope(Dispatchers.IO).launch {
            for (write in writes) {
                val previous = write.previous?.await() ?: NoteSaveResult()
                try {
                    write.completion.complete(save(write, previous))
                } catch (error: Exception) {
                    Log.w("NoteAutosave", "Could not store note", error)
                    write.completion.complete(previous.copy(failure = error))
                }
            }
        }

    private fun save(write: Write, previous: NoteSaveResult): NoteSaveResult {
        // Use the exact committed snapshot of this editor's earlier write. Reading the
        // current row here could adopt a pull that the editor has never displayed.
        val editor =
            previous.note?.let {
                write.editor.copy(id = it.id, draft = it.draft, observed = NoteBaseline(it))
            } ?: write.editor
        val publish =
            write.finish &&
                editor.draft &&
                !previous.recovered &&
                (write.editedDraft || previous.note != null || editor.dirty)
        if (!editor.dirty && !publish) return previous.copy(failure = null)
        val result = history.saveNote(editor, publish, write.atMillis, write.gapMillis)
        return result.copy(recovered = result.recovered || previous.recovered)
    }

    fun closeWhenSaved(cleanup: () -> Unit) {
        worker.invokeOnCompletion { cleanup() }
        writes.close()
    }

    fun submit(
        editor: NoteEditor,
        previous: Deferred<NoteSaveResult>? = null,
    ): Deferred<NoteSaveResult> = enqueue(editor, previous, finish = false, editedDraft = false)

    fun finish(
        editor: NoteEditor,
        previous: Deferred<NoteSaveResult>?,
        editedDraft: Boolean,
    ): Deferred<NoteSaveResult> =
        enqueue(editor, previous, finish = true, editedDraft = editedDraft)

    private fun enqueue(
        editor: NoteEditor,
        previous: Deferred<NoteSaveResult>?,
        finish: Boolean,
        editedDraft: Boolean,
    ): Deferred<NoteSaveResult> {
        val completion = CompletableDeferred<NoteSaveResult>()
        val time = editor.editedAtMillis ?: System.currentTimeMillis()
        check(
            writes
                .trySend(
                    Write(editor, previous, finish, editedDraft, time, burstGapMillis(), completion)
                )
                .isSuccess
        )
        return completion
    }
}
