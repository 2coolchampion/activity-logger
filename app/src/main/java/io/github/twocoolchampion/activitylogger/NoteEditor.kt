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
) {
    companion object {
        fun new(text: String = "") =
            NoteEditor(
                UUID.randomUUID().toString(), text, System.currentTimeMillis(), ZoneId.systemDefault().id, true,
                unsavedSeed = text.takeIf { it.isNotEmpty() },
            )

        fun from(note: TextLog) =
            NoteEditor(note.id, note.text, note.startedAtMillis, note.zoneId, note.draft)
    }
}

/** One queue per process keeps captured edits ordered across navigation and activity recreation. */
internal class NoteAutosave(history: VoiceHistory) {
    private data class Write(val editor: NoteEditor, val done: Boolean, val completion: CompletableDeferred<Boolean>)

    private val writes = Channel<Write>(Channel.UNLIMITED)

    init {
        CoroutineScope(Dispatchers.IO).launch {
            for (write in writes) {
                try {
                    write.completion.complete(history.saveNote(write.editor, write.done))
                } catch (error: Exception) {
                    Log.w("NoteAutosave", "Could not store note", error)
                    write.completion.completeExceptionally(error)
                }
            }
        }
    }

    fun submit(editor: NoteEditor, done: Boolean = false): Deferred<Boolean> {
        val completion = CompletableDeferred<Boolean>()
        check(writes.trySend(Write(editor, done, completion)).isSuccess)
        return completion
    }
}
