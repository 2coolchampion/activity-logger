package io.github.twocoolchampion.activitylogger

import android.util.Log
import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch

internal data class NoteEditor(
    val id: String,
    val text: String,
    val startedAtMillis: Long,
    val zoneId: String,
    val draft: Boolean,
    val unsavedSeed: String? = null,
    val formatJson: String = "",
    val editOffset: Int? = null,
    val editRemovedCount: Int? = null,
    val editedAtMillis: Long? = null,
    val createdByLabel: String? = null,
    val createdByClient: String? = null,
) {
    companion object {
        fun new(text: String = "") =
            NoteEditor(
                UUID.randomUUID().toString(), text, System.currentTimeMillis(), ZoneId.systemDefault().id, true,
                unsavedSeed = text.takeIf { it.isNotEmpty() },
            )

        fun from(note: TextLog) =
            NoteEditor(
                note.id, note.text, note.startedAtMillis, note.zoneId, note.draft,
                formatJson = note.formatJson,
                createdByLabel = note.createdByLabel,
                createdByClient = note.createdByClient,
            )
    }
}

/** One queue per process keeps captured edits ordered across navigation and activity recreation. */
internal class NoteAutosave(
    private val history: VoiceHistory,
    private val burstGapMillis: () -> Long = history::burstGapMillis,
) {
    private data class Write(
        val editor: NoteEditor,
        val done: Boolean,
        val atMillis: Long,
        val gapMillis: Long,
        val completion: CompletableDeferred<Boolean>,
    )

    private val writes = Channel<Write>(Channel.UNLIMITED)

    private val worker = CoroutineScope(Dispatchers.IO).launch {
        for (write in writes) {
            try {
                write.completion.complete(history.saveNote(write.editor, write.done, write.atMillis, write.gapMillis))
            } catch (error: Exception) {
                Log.w("NoteAutosave", "Could not store note", error)
                write.completion.completeExceptionally(error)
            }
        }
    }

    fun closeWhenSaved(cleanup: () -> Unit) {
        worker.invokeOnCompletion { cleanup() }
        writes.close()
    }

    fun submit(editor: NoteEditor, done: Boolean = false): Deferred<Boolean> {
        val completion = CompletableDeferred<Boolean>()
        val time = editor.editedAtMillis ?: System.currentTimeMillis()
        check(writes.trySend(Write(editor, done, time, burstGapMillis(), completion)).isSuccess)
        return completion
    }
}
