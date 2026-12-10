package io.github.twocoolchampion.activitylogger

import java.time.ZoneId
import java.util.UUID

internal data class NoteBaseline(
    val revision: Long?,
    val updatedAt: Long,
    val text: String,
    val formatJson: String,
) {
    constructor(
        note: TextLog
    ) : this(note.syncedRevision, note.updatedAtMillis, note.text, note.formatJson)
}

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
    val observed: NoteBaseline? = null,
    // A refresh starts a new binding. Until the view rebinds, input still belongs to the older
    // version.
    val binding: Any = Any(),
) {
    val dirty: Boolean
        get() =
            text != (observed?.text ?: unsavedSeed.orEmpty()) ||
                formatJson != observed?.formatJson.orEmpty()

    companion object {
        fun new(text: String = "") =
            NoteEditor(
                UUID.randomUUID().toString(),
                text,
                System.currentTimeMillis(),
                ZoneId.systemDefault().id,
                true,
                unsavedSeed = text.takeIf { it.isNotEmpty() },
            )

        fun from(note: TextLog) =
            NoteEditor(
                note.id,
                note.text,
                note.startedAtMillis,
                note.zoneId,
                note.draft,
                formatJson = note.formatJson,
                createdByLabel = note.createdByLabel,
                createdByClient = note.createdByClient,
                observed = NoteBaseline(note),
            )
    }
}
