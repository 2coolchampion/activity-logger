package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import java.time.ZoneId
import java.util.UUID

internal const val NOTE_COLUMNS =
    "id, started_at, zone_id, trashed_at, text, updated_at, draft, format_json, legacy_updated_at, created_by_label, created_by_client, created_by_connection, accepted_at_ms, synced_revision"
internal val journalLogId = Regex("[A-Za-z0-9_-]{1,128}")

internal fun queryNote(db: SQLiteDatabase, clause: String, args: Array<String>? = null): TextLog? =
    db.rawQuery("SELECT $NOTE_COLUMNS FROM text_logs $clause", args).use { rows ->
        if (rows.moveToFirst()) rows.toNote() else null
    }

internal fun Cursor.toNote() =
    TextLog(
        id = getString(0),
        startedAtMillis = getLong(1),
        zoneId = getString(2),
        trashedAtMillis = if (isNull(3)) null else getLong(3),
        text = getString(4),
        updatedAtMillis = getLong(5),
        draft = getInt(6) != 0,
        formatJson = getString(7),
        legacyUpdatedAt = getInt(8) != 0,
        createdByLabel = if (isNull(9)) null else getString(9),
        createdByClient = if (isNull(10)) null else getString(10),
        createdByConnection = if (isNull(11)) null else getString(11),
        acceptedAtMillis = if (isNull(12)) null else getLong(12),
        syncedRevision = if (isNull(13)) null else getLong(13),
    )

/** The change sequence is valid for the duration of [read]. */
internal fun <T> readNoteChanges(
    db: SQLiteDatabase,
    id: String,
    read: (Sequence<NoteChange>) -> T,
): T =
    db.rawQuery(
            """SELECT sequence, group_id, at_ms, kind, offset, removed, inserted, gap_ms,
                  author_label, author_client, author_connection
           FROM note_changes WHERE note_id = ? ORDER BY sequence""",
            arrayOf(id),
        )
        .use { rows ->
            read(
                generateSequence {
                    if (!rows.moveToNext()) null
                    else
                        NoteChange(
                            rows.getInt(0),
                            rows.getInt(1),
                            rows.getLong(2),
                            rows.getString(3),
                            rows.getInt(4),
                            rows.getString(5),
                            rows.getString(6),
                            if (rows.isNull(7)) null else rows.getLong(7),
                            if (rows.isNull(8)) null else rows.getString(8),
                            if (rows.isNull(9)) null else rows.getString(9),
                            if (rows.isNull(10)) null else rows.getString(10),
                        )
                }
            )
        }

internal data class NoteEditResult(val saved: NoteSaveResult, val outboxChanged: Boolean = false)

/** The note, its edit history and its outbox event commit together. */
internal fun saveNoteEdit(
    db: SQLiteDatabase,
    stage: MigrationStageStore?,
    editor: NoteEditor,
    publishDraft: Boolean,
    atMillis: Long,
    burstGapMillis: Long,
): NoteEditResult =
    db.stageTransaction {
        val prior = queryNote(db, "WHERE id = ?", arrayOf(editor.id))
        if (!editor.dirty && (!publishDraft || prior?.draft != true)) {
            return@stageTransaction NoteEditResult(NoteSaveResult())
        }
        if (!matchesObservation(db, stage, editor.observed, prior)) {
            // Keep formatting in a local draft and offer the text in cloud recovery
            // when the original has an accepted revision.
            prior?.syncedRevision?.let { revision ->
                stage?.recordPulledConflict(db, editor.id, revision, editor.text)
            }
            val copy = editor.copy(id = UUID.randomUUID().toString(), startedAtMillis = atMillis)
            return@stageTransaction NoteEditResult(
                NoteSaveResult(
                    writeNote(db, copy, prior = null, draft = true, atMillis, burstGapMillis),
                    recovered = true,
                )
            )
        }
        if (prior == null && editor.text.isBlank())
            return@stageTransaction NoteEditResult(NoteSaveResult())
        val draft = (prior?.draft ?: editor.draft) && !publishDraft
        val note = writeNote(db, editor, prior, draft, atMillis, burstGapMillis)
        val outbox = stage?.takeIf { !draft && it.active(db) }
        if (outbox != null) {
            val changes = readNoteChanges(db, note.id) { it.toList() }
            outbox.record(
                db,
                note.id,
                MigrationNote(note, changes),
                baseRevision = prior?.syncedRevision,
            )
        }
        NoteEditResult(NoteSaveResult(note), outboxChanged = outbox != null)
    }

private fun matchesObservation(
    db: SQLiteDatabase,
    stage: MigrationStageStore?,
    observed: NoteBaseline?,
    prior: TextLog?,
): Boolean {
    if (observed == null || prior == null) return observed == null && prior == null
    if (
        prior.trashedAtMillis != null ||
            observed.updatedAt != prior.updatedAtMillis ||
            observed.text != prior.text ||
            observed.formatJson != prior.formatJson
    )
        return false
    if (observed.revision == prior.syncedRevision) return true
    val from = observed.revision ?: return false
    val to = prior.syncedRevision ?: return false
    return stage?.hasAcknowledgedRevisions(db, prior.id, from, to) == true
}

private fun writeNote(
    db: SQLiteDatabase,
    editor: NoteEditor,
    prior: TextLog?,
    draft: Boolean,
    atMillis: Long,
    burstGapMillis: Long,
): TextLog {
    val contentChanged = editor.text != prior?.text
    val values =
        ContentValues().apply {
            put("format_json", editor.formatJson)
            put("draft", draft)
            if (contentChanged) {
                put("text", editor.text)
                put("updated_at", atMillis)
                put("legacy_updated_at", false)
            }
        }
    if (prior == null) {
        values.put("id", editor.id)
        values.put("started_at", editor.startedAtMillis)
        values.put("zone_id", editor.zoneId)
        db.insertOrThrow("text_logs", null, values)
    } else {
        check(db.update("text_logs", values, "id = ?", arrayOf(editor.id)) == 1)
    }
    if (prior == null && editor.text.isEmpty()) {
        insertChange(db, editor.id, NoteChange.baseline("", atMillis))
    } else if (contentChanged) {
        // A recovery draft has no prior text, so the original editor's native edit range does
        // not apply.
        val delta =
            TextDelta.between(
                prior?.text.orEmpty(),
                editor.text,
                editor.editOffset.takeIf { prior != null },
                editor.editRemovedCount.takeIf { prior != null },
            )
        appendChange(db, editor.id, atMillis, burstGapMillis, delta)
    }
    return checkNotNull(queryNote(db, "WHERE id = ?", arrayOf(editor.id)))
}

private fun appendChange(db: SQLiteDatabase, id: String, time: Long, gap: Long, delta: TextDelta) {
    val change =
        db.rawQuery(
                """SELECT sequence, group_id, kind, at_ms, author_connection, author_client, author_label
           FROM note_changes WHERE note_id = ? ORDER BY sequence DESC LIMIT 1""",
                arrayOf(id),
            )
            .use { last ->
                val exists = last.moveToFirst()
                val sequence = if (exists) last.getInt(0) + 1 else 1
                val lastIsLocal = exists && last.isNull(4) && last.isNull(5) && last.isNull(6)
                val continuesGroup =
                    lastIsLocal &&
                        delta.kind == last.getString(2) &&
                        time >= last.getLong(3) &&
                        time - last.getLong(3) < gap
                NoteChange(
                    sequence,
                    if (continuesGroup) last.getInt(1) else sequence,
                    time,
                    delta.kind,
                    delta.offset,
                    delta.removed,
                    delta.inserted,
                    gap,
                )
            }
    insertChange(db, id, change)
}

internal fun insertChange(db: SQLiteDatabase, id: String, change: NoteChange) {
    db.insertOrThrow(
        "note_changes",
        null,
        ContentValues().apply {
            put("note_id", id)
            put("sequence", change.sequence)
            put("group_id", change.groupId)
            put("at_ms", change.atMillis)
            put("kind", change.kind)
            put("offset", change.offset)
            put("removed", change.removed)
            put("inserted", change.inserted)
            put("gap_ms", change.gapMillis)
            put("author_label", change.authorLabel)
            put("author_client", change.authorClient)
            put("author_connection", change.authorConnection)
        },
    )
}

internal fun insertAcceptedText(db: SQLiteDatabase, note: MigrationNote, trashedAt: Long? = null) {
    val log = note.log
    db.insertOrThrow(
        "text_logs",
        null,
        ContentValues().apply {
            put("id", log.id)
            put("started_at", log.startedAtMillis)
            put("zone_id", log.zoneId)
            put("text", log.text)
            put("updated_at", log.updatedAtMillis)
            put("trashed_at", trashedAt)
            put("draft", false)
            put("format_json", log.formatJson)
            put("legacy_updated_at", log.legacyUpdatedAt)
            put("created_by_label", log.createdByLabel)
            put("created_by_client", log.createdByClient)
            put("created_by_connection", log.createdByConnection)
            put("accepted_at_ms", log.acceptedAtMillis)
            put("synced_revision", log.syncedRevision)
        },
    )
    note.changes.forEach { insertChange(db, log.id, it) }
}

internal data class JournalPullResult(val applied: Int, val revisionChanged: Boolean)

internal fun applyJournalPull(
    db: SQLiteDatabase,
    stage: MigrationStageStore,
    expectedCursor: String?,
    page: SyncedChangesPage,
    gap: Long,
): JournalPullResult =
    db.stageTransaction {
        var applied = 0
        var revisionChanged = false
        for (change in page.changes) {
            when (applyJournalChange(db, stage, change, gap)) {
                PullEffect.CONTENT -> applied++
                PullEffect.REVISION -> revisionChanged = true
                PullEffect.SKIPPED -> Unit
            }
        }
        if (page.cursor != null && page.cursor != expectedCursor) {
            stage.advanceCursor(db, expectedCursor, page.cursor)
        }
        JournalPullResult(applied, revisionChanged)
    }

private enum class PullEffect {
    CONTENT,
    REVISION,
    SKIPPED,
}

private fun applyJournalChange(
    db: SQLiteDatabase,
    stage: MigrationStageStore,
    change: SyncedChange,
    gap: Long,
): PullEffect {
    val text = change.text
    val provenance = change.provenance
    if (change.deleted || text == null || provenance == null || change.hasMigrationPayload) {
        return PullEffect.SKIPPED
    }
    if (!journalLogId.matches(change.noteId) || text.toByteArray().size > MAX_NOTE_UTF8_BYTES) {
        return PullEffect.SKIPPED
    }
    val existing = queryNote(db, "WHERE id = ?", arrayOf(change.noteId))
    if (existing == null) {
        if (stage.hasRecordedDeletion(db, change.noteId)) return PullEffect.SKIPPED
        insertPulledNote(db, change, provenance, text, gap)
        return PullEffect.CONTENT
    }
    if (
        existing.trashedAtMillis != null ||
            (existing.syncedRevision != null && change.revision <= existing.syncedRevision)
    )
        return PullEffect.SKIPPED
    return updatePulledNote(db, stage, change, existing, provenance, text, gap)
}

private fun insertPulledNote(
    db: SQLiteDatabase,
    change: SyncedChange,
    provenance: SyncedNoteProvenance,
    text: String,
    gap: Long,
) {
    val createdAtMillis =
        (provenance.createdAtMillis
                ?: provenance.sourceCreatedAtMillis
                ?: provenance.acceptedAtMillis
                ?: System.currentTimeMillis())
            .coerceAtLeast(0L)
    val zoneId = provenance.captureZone?.takeIf { runCatching { ZoneId.of(it) }.isSuccess } ?: "UTC"
    db.insertOrThrow(
        "text_logs",
        null,
        ContentValues().apply {
            put("id", change.noteId)
            put("started_at", createdAtMillis)
            put("zone_id", zoneId)
            putNull("trashed_at")
            put("text", text)
            put("updated_at", createdAtMillis)
            put("draft", false)
            put("format_json", "")
            put("legacy_updated_at", false)
            put("created_by_label", provenance.label)
            put("created_by_client", provenance.clientName)
            put("created_by_connection", provenance.connectionId)
            put("accepted_at_ms", provenance.acceptedAtMillis)
            put("synced_revision", change.revision)
        },
    )
    insertChange(
        db,
        change.noteId,
        NoteChange(
            sequence = 1,
            groupId = 1,
            atMillis = createdAtMillis,
            kind = if (text.isNotEmpty()) "insert" else "baseline",
            offset = 0,
            removed = "",
            inserted = text,
            gapMillis = if (text.isNotEmpty()) gap else null,
            authorLabel = provenance.label,
            authorClient = provenance.clientName,
            authorConnection = provenance.connectionId,
        ),
    )
}

private fun updatePulledNote(
    db: SQLiteDatabase,
    stage: MigrationStageStore,
    change: SyncedChange,
    existing: TextLog,
    provenance: SyncedNoteProvenance,
    text: String,
    gap: Long,
): PullEffect {
    if (stage.hasPendingEvent(db, change.noteId) && existing.text != text) {
        stage.recordPulledConflict(db, change.noteId, change.revision, existing.text)
    }
    val editedAtMillis =
        (provenance.editedAtMillis
                ?: provenance.sourceEditedAtMillis
                ?: provenance.acceptedAtMillis
                ?: System.currentTimeMillis())
            .coerceAtLeast(0L)
    if (existing.text != text) {
        db.update(
            "text_logs",
            ContentValues().apply {
                put("text", text)
                put("updated_at", editedAtMillis)
                put("legacy_updated_at", false)
                put("format_json", "")
                put("synced_revision", change.revision)
            },
            "id = ?",
            arrayOf(change.noteId),
        )
        val nextSequence =
            db.rawQuery(
                    "SELECT coalesce(max(sequence), 0) FROM note_changes WHERE note_id = ?",
                    arrayOf(change.noteId),
                )
                .use { rows -> if (rows.moveToFirst()) rows.getInt(0) + 1 else 1 }
        val delta = TextDelta.between(existing.text, text, null, null)
        insertChange(
            db,
            change.noteId,
            NoteChange(
                sequence = nextSequence,
                groupId = nextSequence,
                atMillis = editedAtMillis,
                kind = delta.kind,
                offset = delta.offset,
                removed = delta.removed,
                inserted = delta.inserted,
                gapMillis = gap,
                authorLabel = provenance.label,
                authorClient = provenance.clientName,
                authorConnection = provenance.connectionId,
            ),
        )
        return PullEffect.CONTENT
    } else {
        db.update(
            "text_logs",
            ContentValues().apply { put("synced_revision", change.revision) },
            "id = ?",
            arrayOf(change.noteId),
        )
        return PullEffect.REVISION
    }
}
