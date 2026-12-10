package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.media.MediaExtractor
import android.media.MediaFormat
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow

// Keep individual rows below Android's CursorWindow limit, including multibyte text.
internal const val MAX_NOTE_UTF8_BYTES = 512 * 1024

internal sealed interface JournalEntry {
    val id: String
    val startedAtMillis: Long
    val zoneId: String
    val trashedAtMillis: Long?
}

internal data class VoiceLog(
    override val id: String,
    override val startedAtMillis: Long,
    val durationMillis: Long,
    override val zoneId: String,
    val interrupted: Boolean,
    override val trashedAtMillis: Long?,
) : JournalEntry

internal data class TextLog(
    override val id: String,
    override val startedAtMillis: Long,
    override val zoneId: String,
    override val trashedAtMillis: Long?,
    val text: String,
    val updatedAtMillis: Long,
    val draft: Boolean,
    val formatJson: String = "",
    val legacyUpdatedAt: Boolean = false,
    val createdByLabel: String? = null,
    val createdByClient: String? = null,
    val createdByConnection: String? = null,
    val acceptedAtMillis: Long? = null,
    val syncedRevision: Long? = null,
) : JournalEntry

internal class VoiceHistory(
    private val context: Context,
    private val waveforms: VoiceWaveforms? = null,
    private val enableCloudSync: Boolean = false,
    private val onMigrationOutboxChanged: ((VoiceHistory) -> Unit)? = null,
) {
    private val files = File(context.filesDir, "recordings")
    private val restoreStage = File(context.filesDir, "pending-journal-restore")
    private val stagedRecordings = File(restoreStage, "recordings")
    private var restoreInProgress = false
    private val database = VoiceDatabase(context)
    val migrationStage =
        if (enableCloudSync) {
            MigrationStageStore {
                open()
                database.writableDatabase
            }
        } else null
    private var opened = false
    private val pendingRecovery = mutableSetOf<String>()
    val feedVersion = MutableStateFlow(0L)
    val feed = JournalFeed {
        open()
        database.readableDatabase
    }

    fun burstGapMillis() = noteHistoryDebounceMillis(context)

    @Synchronized
    fun open() {
        if (opened && pendingRecovery.isEmpty()) return
        if (!opened) {
            migrationStage?.initialize(database.writableDatabase)
            recoverRestore(database.writableDatabase)
            cleanDiscarded(database.writableDatabase)
            database.writableDatabase
                .rawQuery("SELECT id FROM voice_logs WHERE state = 'pending'", null)
                .use { rows -> while (rows.moveToNext()) pendingRecovery.add(rows.getString(0)) }
        }
        // A failure recovering one pending file should not hide the rest of history.
        pendingRecovery.removeAll { id ->
            runCatching { complete(id, interrupted = true) }
                .onFailure { Log.w("VoiceHistory", "Could not recover a pending voice log", it) }
                .isSuccess
        }
        refresh()
        opened = true
    }

    @Synchronized
    fun close() {
        database.close()
    }

    @Synchronized
    fun begin(id: String): File {
        open()
        if (!files.isDirectory && !files.mkdirs()) {
            throw IOException("Cannot create the recordings directory")
        }
        database.writableDatabase.insertOrThrow(
            "voice_logs",
            null,
            ContentValues().apply {
                put("id", id)
                put("started_at", System.currentTimeMillis())
                put("zone_id", ZoneId.systemDefault().id)
                put("state", "pending")
            },
        )
        return audioFile(id)
    }

    @Synchronized
    fun markStarted(id: String, startedAt: Long) {
        database.writableDatabase.update(
            "voice_logs",
            ContentValues().apply {
                put("started_at", startedAt)
                put("zone_id", ZoneId.systemDefault().id)
            },
            "id = ? AND state = 'pending'",
            arrayOf(id),
        )
    }

    @Synchronized
    fun finish(id: String, interrupted: Boolean): Boolean {
        return try {
            val saved = complete(id, interrupted)
            refresh()
            saved
        } catch (error: Exception) {
            pendingRecovery.add(id)
            throw error
        }
    }

    fun moveToTrash(id: String, now: Long) {
        moveToTrash(setOf(id), now)
    }

    fun moveToTrash(ids: Set<String>, now: Long): Set<String> =
        changeTrash(
            ids,
            ContentValues().apply { put("trashed_at", now) },
            "trashed_at IS NULL",
            emptyArray(),
            restoring = false,
        )

    fun restore(id: String, now: Long) {
        restore(setOf(id), now)
    }

    fun restore(ids: Set<String>, now: Long): Set<String> =
        changeTrash(
            ids,
            ContentValues().apply { putNull("trashed_at") },
            "trashed_at > ?",
            arrayOf(trashCutoff(now).toString()),
            restoring = true,
        )

    private fun changeTrash(
        ids: Set<String>,
        values: ContentValues,
        condition: String,
        args: Array<String>,
        restoring: Boolean,
    ): Set<String> {
        var outboxChanged = false
        val affected =
            synchronized(this) {
                open()
                val db = database.writableDatabase
                val updated = mutableSetOf<String>()
                db.beginTransaction()
                try {
                    for (id in ids) {
                        val selection = "id = ? AND $condition"
                        val bindings = arrayOf(id, *args)
                        val stage = localOutbox(db)
                        val existingNote = queryNote("WHERE $selection", bindings)
                        val savedNote = stage != null && existingNote?.draft == false
                        val voice =
                            db.update(
                                "voice_logs",
                                values,
                                "$selection AND state IN ('saved', 'interrupted')",
                                bindings,
                            )
                        if (
                            restoring &&
                                enableCloudSync &&
                                savedNote &&
                                existingNote != null &&
                                stage != null &&
                                stage.hasRecordedDeletion(db, id)
                        ) {
                            // Cloud sync permanently retires deleted note IDs. Restore under a
                            // fresh ID so
                            // the restored note and future edits sync cleanly instead of colliding
                            // with the tombstone.
                            val changes = readNoteChanges(id) { it.toList() }
                            val restoredId = UUID.randomUUID().toString()
                            val restored =
                                existingNote.copy(
                                    id = restoredId,
                                    trashedAtMillis = null,
                                    syncedRevision = null,
                                )
                            val removed = db.delete("text_logs", selection, bindings)
                            if (removed > 0) {
                                insertAcceptedText(
                                    db,
                                    MigrationNote(restored, changes),
                                    trashedAt = null,
                                )
                                stage.record(
                                    db,
                                    restoredId,
                                    MigrationNote(restored, changes),
                                    baseRevision = null,
                                )
                                outboxChanged = true
                                updated.add(restoredId)
                            }
                            if (voice > 0) updated.add(id)
                        } else {
                            val note = db.update("text_logs", values, selection, bindings)
                            if (note > 0 && savedNote) {
                                stage?.record(
                                    db,
                                    id,
                                    migrationNote(id),
                                    baseRevision = existingNote?.syncedRevision,
                                )
                                outboxChanged = true
                            }
                            if (voice + note > 0) updated.add(id)
                        }
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
                refresh()
                updated
            }
        if (outboxChanged) onMigrationOutboxChanged?.invoke(this)
        return affected
    }

    @Synchronized
    fun discardPending(id: String) {
        val db = database.writableDatabase
        val marked =
            db.update(
                "voice_logs",
                ContentValues().apply { put("state", "discarded") },
                "id = ? AND state = 'pending'",
                arrayOf(id),
            )
        if (marked == 0) return
        pendingRecovery.remove(id)
        cleanDiscarded(db)
        refresh()
    }

    @Synchronized
    fun deletePermanently(ids: Set<String>) {
        val db = database.writableDatabase
        db.beginTransaction()
        try {
            val state = ContentValues().apply { put("state", "discarded") }
            for (id in ids) {
                val args = arrayOf(id)
                db.update(
                    "voice_logs",
                    state,
                    "id = ? AND trashed_at IS NOT NULL AND state IN ('saved', 'interrupted')",
                    args,
                )
                db.delete("text_logs", "id = ? AND trashed_at IS NOT NULL", args)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        cleanDiscarded(db)
        refresh()
    }

    private fun cleanDiscarded(db: SQLiteDatabase) {
        val discarded =
            db.rawQuery("SELECT id FROM voice_logs WHERE state = 'discarded'", null).use { rows ->
                buildList { while (rows.moveToNext()) add(rows.getString(0)) }
            }
        for (id in discarded) {
            val audio = audioFile(id)
            val segmentsRemoved = RecordingSegments(audio).cleanUp()
            val audioRemoved = !audio.exists() || audio.delete()
            waveforms?.remove(audio)
            if (segmentsRemoved && audioRemoved) {
                db.delete("voice_logs", "id = ? AND state = 'discarded'", arrayOf(id))
            } else {
                Log.w(
                    "VoiceHistory",
                    "Could not remove discarded recording files. Cleanup can retry on launch.",
                )
            }
        }
    }

    @Synchronized
    fun restoreEligibility(): RestoreEligibility {
        open()
        return restoreEligibility(database.readableDatabase)
    }

    private fun restoreEligibility(db: SQLiteDatabase): RestoreEligibility {
        var active = 0
        var trashed = 0
        db.rawQuery(
                "SELECT trashed_at IS NOT NULL, COUNT(*) FROM text_logs GROUP BY trashed_at IS NOT NULL",
                null,
            )
            .use { rows ->
                while (rows.moveToNext()) {
                    if (rows.getInt(0) == 0) active = rows.getInt(1) else trashed = rows.getInt(1)
                }
            }

        val failed = mutableListOf<FailedRestoreRecording>()
        val unmatched = files.listFiles()?.toMutableSet()
        var pending = 0
        var cleanup = false
        db.rawQuery("SELECT id, started_at, state, trashed_at FROM voice_logs", null).use { rows ->
            while (rows.moveToNext()) {
                val id = rows.getString(0)
                val audio = audioFile(id)
                val segments = RecordingSegments(audio)
                unmatched?.remove(audio)
                unmatched?.remove(segments.directory)
                when (rows.getString(2)) {
                    "saved",
                    "interrupted" -> if (rows.isNull(3)) active++ else trashed++
                    "pending" -> pending++
                    "failed" ->
                        failed.add(
                            FailedRestoreRecording(id, rows.getLong(1), segments.hasRetainedData())
                        )
                    else -> cleanup = true
                }
            }
        }
        val unmatchedFiles = files.exists() && (unmatched == null || unmatched.isNotEmpty())
        return RestoreEligibility(
            activeLogs = active,
            trashedLogs = trashed,
            pendingRecordings = pending,
            failedRecordings = failed.sortedByDescending { it.startedAtMillis },
            incompleteCleanup = cleanup,
            unrecognizedFiles = unmatchedFiles,
        )
    }

    /**
     * Called only after confirmation. A stale empty-row confirmation cannot authorize removing
     * newly discovered audio.
     */
    @Synchronized
    fun removeFailedRecording(recording: FailedRestoreRecording) {
        open()
        require(SAFE_ID.matches(recording.id))
        val audio = audioFile(recording.id)
        check(recording.hasRetainedData || !RecordingSegments(audio).hasRetainedData()) {
            "This failed recording has audio files. Review it again before deleting."
        }
        val db = database.writableDatabase
        val marked =
            db.update(
                "voice_logs",
                ContentValues().apply { put("state", "discarded") },
                "id = ? AND started_at = ? AND state = 'failed'",
                arrayOf(recording.id, recording.startedAtMillis.toString()),
            )
        check(marked == 1) { "This failed recording changed. Review it again before removing it." }
        cleanDiscarded(db)
        refresh()
        val remaining =
            db.rawQuery("SELECT 1 FROM voice_logs WHERE id = ?", arrayOf(recording.id)).use {
                it.moveToFirst()
            }
        check(!remaining) {
            "Some recording files could not be deleted. Restart Activity Logger and check again."
        }
    }

    @Synchronized
    fun latestDraft(): TextLog? {
        open()
        return queryNote(
            "WHERE draft = 1 AND trashed_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 1"
        )
    }

    @Synchronized
    fun getNote(id: String): TextLog? {
        open()
        return queryNote("WHERE id = ?", arrayOf(id))
    }

    private fun queryNote(clause: String, args: Array<String>? = null): TextLog? =
        queryNote(database.readableDatabase, clause, args)

    private fun queryNote(
        db: SQLiteDatabase,
        clause: String,
        args: Array<String>? = null,
    ): TextLog? =
        db.rawQuery("SELECT $NOTE_COLUMNS FROM text_logs $clause", args).use { rows ->
            if (rows.moveToFirst()) rows.toNote() else null
        }

    private fun Cursor.toNote() =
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

    @Synchronized
    fun noteChanges(id: String): List<NoteChange> {
        open()
        return readNoteChanges(id) { it.toList() }
    }

    /** The change sequence is valid for the duration of [read]. */
    private fun <T> readNoteChanges(id: String, read: (Sequence<NoteChange>) -> T): T =
        readNoteChanges(database.readableDatabase, id, read)

    private fun <T> readNoteChanges(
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

    fun saveNote(
        editor: NoteEditor,
        publishDraft: Boolean,
        atMillis: Long = editor.editedAtMillis ?: System.currentTimeMillis(),
        burstGapMillis: Long = burstGapMillis(),
    ): NoteSaveResult {
        require(editor.text.toByteArray().size <= MAX_NOTE_UTF8_BYTES) {
            "This note exceeds the size limit."
        }
        require(editor.formatJson.toByteArray().size <= MAX_NOTE_UTF8_BYTES) {
            "This note's formatting exceeds the size limit."
        }
        require(burstGapMillis > 0)
        var outboxChanged = false
        val saved =
            synchronized(this) {
                open()
                val db = database.writableDatabase
                // Update the document and append its edit in one transaction, even across database
                // connections.
                val result =
                    db.stageTransaction {
                        val prior = queryNote(db, "WHERE id = ?", arrayOf(editor.id))
                        if (!editor.dirty && (!publishDraft || prior?.draft != true)) {
                            return@stageTransaction NoteSaveResult()
                        }
                        if (!matchesObservation(db, editor.observed, prior)) {
                            // Keep the formatting in a normal local draft. The existing cloud
                            // recovery
                            // screen also offers the text when the original has an accepted
                            // revision.
                            prior?.syncedRevision?.let { revision ->
                                migrationStage?.recordPulledConflict(
                                    db,
                                    editor.id,
                                    revision,
                                    editor.text,
                                )
                            }
                            val copy =
                                editor.copy(
                                    id = UUID.randomUUID().toString(),
                                    startedAtMillis = atMillis,
                                )
                            return@stageTransaction NoteSaveResult(
                                writeNote(
                                    db,
                                    copy,
                                    prior = null,
                                    draft = true,
                                    atMillis,
                                    burstGapMillis,
                                ),
                                recovered = true,
                            )
                        }
                        if (prior == null && editor.text.isBlank())
                            return@stageTransaction NoteSaveResult()
                        val draft = (prior?.draft ?: editor.draft) && !publishDraft
                        val note = writeNote(db, editor, prior, draft, atMillis, burstGapMillis)
                        if (!draft)
                            localOutbox(db)?.let { stage ->
                                val changes = readNoteChanges(db, note.id) { it.toList() }
                                stage.record(
                                    db,
                                    note.id,
                                    MigrationNote(note, changes),
                                    baseRevision = prior?.syncedRevision,
                                )
                                outboxChanged = true
                            }
                        NoteSaveResult(note)
                    }
                if (result.note != null) refresh()
                result
            }
        if (outboxChanged)
            runCatching { onMigrationOutboxChanged?.invoke(this) }
                .onFailure { Log.w("VoiceHistory", "Could not schedule saved note for sync", it) }
        return saved
    }

    private fun matchesObservation(
        db: SQLiteDatabase,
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
        return migrationStage?.hasAcknowledgedRevisions(db, prior.id, from, to) == true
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

    private fun appendChange(
        db: SQLiteDatabase,
        id: String,
        time: Long,
        gap: Long,
        delta: TextDelta,
    ) {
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

    private fun localOutbox(db: SQLiteDatabase): MigrationStageStore? =
        migrationStage?.takeIf { it.active(db) }

    private fun insertChange(db: SQLiteDatabase, id: String, change: NoteChange) {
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

    private fun insertAcceptedText(
        db: SQLiteDatabase,
        note: MigrationNote,
        trashedAt: Long? = null,
    ) {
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

    @Synchronized
    fun applyPulledChanges(expectedCursor: String?, page: SyncedChangesPage): Int {
        val stage = checkNotNull(migrationStage)
        open()
        val db = database.writableDatabase
        var applied = 0
        var revisionChanged = false
        val gap = burstGapMillis()
        db.stageTransaction {
            for (change in page.changes) {
                val text = change.text
                val provenance = change.provenance
                if (
                    change.deleted ||
                        text == null ||
                        provenance == null ||
                        change.hasMigrationPayload
                )
                    continue
                if (
                    !SAFE_ID.matches(change.noteId) || text.toByteArray().size > MAX_NOTE_UTF8_BYTES
                )
                    continue
                val existing = queryNote(db, "WHERE id = ?", arrayOf(change.noteId))
                if (existing == null) {
                    if (stage.hasRecordedDeletion(db, change.noteId)) continue
                    val createdAtMillis =
                        (provenance.createdAtMillis
                                ?: provenance.sourceCreatedAtMillis
                                ?: provenance.acceptedAtMillis
                                ?: System.currentTimeMillis())
                            .coerceAtLeast(0L)
                    val zoneId =
                        provenance.captureZone?.takeIf { runCatching { ZoneId.of(it) }.isSuccess }
                            ?: "UTC"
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
                    applied++
                } else {
                    if (existing.trashedAtMillis != null) continue
                    if (
                        existing.syncedRevision != null &&
                            change.revision <= existing.syncedRevision
                    )
                        continue
                    if (stage.hasPendingEvent(db, change.noteId) && existing.text != text) {
                        stage.recordPulledConflict(
                            db,
                            change.noteId,
                            change.revision,
                            existing.text,
                        )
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
                        applied++
                    } else {
                        db.update(
                            "text_logs",
                            ContentValues().apply { put("synced_revision", change.revision) },
                            "id = ?",
                            arrayOf(change.noteId),
                        )
                        revisionChanged = true
                    }
                }
            }
            if (page.cursor != null && page.cursor != expectedCursor) {
                stage.advanceCursor(db, expectedCursor, page.cursor)
            }
        }
        if (applied > 0 || revisionChanged) refresh()
        return applied
    }

    @Synchronized
    fun backupEntries(): List<BackupLog> =
        journalSnapshot()
            .filter { it.trashedAtMillis == null }
            .map { entry ->
                val log = entry.toBackupLog()
                if (entry is TextLog) log.copy(changes = noteChanges(entry.id)) else log
            }

    @Synchronized
    fun textMigrationCheckpoint(): TextMigrationCheckpoint {
        open()
        val db = database.writableDatabase
        // The text and its history share a snapshot even when another connection is writing.
        db.beginTransactionNonExclusive()
        try {
            val saved = migrationNotes(db)
            db.setTransactionSuccessful()
            return TextMigrationCheckpoint(saved)
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun startMigrationUpload(
        checkpointId: String,
        connection: CloudSyncConnection,
        sessionId: String? = null,
    ) {
        val stage = checkNotNull(migrationStage)
        open()
        val db = database.writableDatabase
        db.stageTransaction {
            val snapshot = TextMigrationCheckpoint(migrationNotes(db)).preview()
            check(snapshot.checkpointId == checkpointId) {
                "Refresh the preview before uploading changed text."
            }
            if (sessionId == null) stage.start(db, connection, snapshot.notes)
            else stage.start(db, connection, snapshot.notes, sessionId)
        }
    }

    @Synchronized
    fun stagedMigrationCheckpoint(): MigrationStageCheckpoint? {
        val stage = checkNotNull(migrationStage)
        open()
        val db = database.writableDatabase
        return db.stageTransaction {
            stage.checkpoint(db) { TextMigrationCheckpoint(migrationNotes(db)).preview().notes }
        }
    }

    @Synchronized
    fun completeMigrationRollback(receipt: MigrationRollbackReceipt) {
        val stage = checkNotNull(migrationStage)
        open()
        val db = database.writableDatabase
        db.stageTransaction {
            stage.completeRollback(
                db,
                receipt,
                TextMigrationCheckpoint(migrationNotes(db)).preview().notes,
            )
        }
    }

    private fun migrationNotes(db: SQLiteDatabase): List<MigrationNote> =
        db.rawQuery(
                "SELECT $NOTE_COLUMNS FROM text_logs WHERE draft = 0 AND trashed_at IS NULL ORDER BY id",
                null,
            )
            .use { rows ->
                buildList { while (rows.moveToNext()) add(migrationNote(rows.toNote())) }
            }

    private fun migrationNote(id: String): MigrationNote? =
        queryNote("WHERE id = ?", arrayOf(id))
            ?.takeUnless { it.draft || it.trashedAtMillis != null }
            ?.let(::migrationNote)

    private fun migrationNote(note: TextLog) =
        MigrationNote(note, readNoteChanges(note.id) { it.toList() })

    @Synchronized
    fun backupFingerprints(
        fingerprint: (BackupLog, Sequence<NoteChange>) -> String
    ): Map<String, String> {
        open()
        return buildMap {
            for (entry in voiceSnapshot()) {
                if (entry.trashedAtMillis == null)
                    put(entry.id, fingerprint(entry.toBackupLog(), emptySequence()))
            }
            database.readableDatabase
                .rawQuery("SELECT $NOTE_COLUMNS FROM text_logs WHERE trashed_at IS NULL", null)
                .use { rows ->
                    while (rows.moveToNext()) {
                        val entry = rows.toNote()
                        put(
                            entry.id,
                            readNoteChanges(entry.id) { fingerprint(entry.toBackupLog(), it) },
                        )
                    }
                }
        }
    }

    private fun JournalEntry.toBackupLog(): BackupLog =
        when (this) {
            is VoiceLog ->
                BackupLog(
                    id = id,
                    startedAtMillis = startedAtMillis,
                    zoneId = zoneId,
                    durationMillis = durationMillis,
                    interrupted = interrupted,
                )
            is TextLog ->
                BackupLog(
                    id = id,
                    startedAtMillis = startedAtMillis,
                    zoneId = zoneId,
                    text = text,
                    updatedAtMillis = updatedAtMillis,
                    formatJson = formatJson,
                    draft = draft,
                )
        }

    /**
     * Downloads run outside the journal monitor. [activateWith] runs the commit callback
     * synchronously and can guard it with the caller's Drive lock. The Drive lock is acquired
     * before the journal monitor.
     */
    fun restoreFrom(
        activateWith: (() -> Unit) -> Unit = { it() },
        prepare: (File) -> StagedJournal,
    ) {
        reserveRestoreStage()
        try {
            val journal = prepare(restoreStage)
            syncStagedRecordings(journal)
            activateWith { activateRestore(journal) }
        } finally {
            releaseRestoreStage()
        }
    }

    @Synchronized
    private fun reserveRestoreStage() {
        check(!restoreInProgress) { "A journal restore is already running." }
        open()
        val db = database.writableDatabase
        recoverRestore(db)
        restoreEligibility(db).requireEmpty()
        check(stagedRecordings.mkdirs()) { "Could not stage the restore." }
        restoreInProgress = true
    }

    private fun syncStagedRecordings(journal: StagedJournal) {
        val ids = mutableSetOf<String>()
        val expected = mutableSetOf<String>()
        for (entry in journal.logs) {
            val log = entry.metadata
            require(SAFE_ID.matches(log.id) && ids.add(log.id)) {
                "The backup has invalid or duplicate log identifiers."
            }
            if (entry.note == null) {
                require(log.durationMillis != null && log.durationMillis > 0) {
                    "A recording has invalid metadata."
                }
                expected.add("${log.id}.m4a")
            } else {
                require(log.durationMillis == null) { "A note has invalid metadata." }
            }
        }
        val recordings =
            requireNotNull(stagedRecordings.listFiles()) {
                "The staged recordings are unavailable."
            }
        check(
            recordings.size == expected.size &&
                recordings.all { it.name in expected && it.isFile && it.length() > 0 }
        ) {
            "The staged recordings do not match the backup."
        }
        for (file in recordings) {
            RandomAccessFile(file, "rw").use { it.fd.sync() }
        }
    }

    private fun markRestorePromotion() {
        // The matching marker moves with the audio directory. Either file alone is ambiguous.
        val identifier = UUID.randomUUID().toString().toByteArray()
        for (parent in listOf(restoreStage, stagedRecordings)) {
            FileOutputStream(File(parent, RESTORE_PROMOTION_MARKER)).use { output ->
                output.write(identifier)
                output.fd.sync()
            }
            syncRestoreDirectory(parent)
        }
        syncRestoreDirectory(context.filesDir)
    }

    private fun activateRestore(journal: StagedJournal) {
        var outboxChanged = false
        synchronized(this) {
            val db = database.writableDatabase
            try {
                db.beginTransaction()
                try {
                    restoreEligibility(db).requireEmpty()
                    if (journal.logs.isEmpty()) return@synchronized
                    val stage = localOutbox(db)
                    for (entry in journal.logs) {
                        insertRestoredLog(db, entry)
                        if (stage != null && entry.note != null && !entry.metadata.draft) {
                            val id = entry.metadata.id
                            stage.record(db, id, checkNotNull(migrationNote(id)))
                            outboxChanged = true
                        }
                    }
                    markRestorePromotion()
                    if (files.exists())
                        check(files.delete()) { "The recordings directory is in use." }
                    check(stagedRecordings.renameTo(files)) {
                        "Could not activate the restored recordings."
                    }
                    // Persist the rename in both directories before SQLite commits the recording
                    // rows.
                    syncRestoreDirectory(restoreStage)
                    syncRestoreDirectory(context.filesDir)
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            } catch (failure: Throwable) {
                // Roll back a promoted folder before releasing the monitor and letting capture
                // resume.
                try {
                    recoverRestore(db)
                } catch (cleanup: Throwable) {
                    opened = false
                    failure.addSuppressed(cleanup)
                }
                throw failure
            }
            refresh()
        }
        if (outboxChanged) onMigrationOutboxChanged?.invoke(this)
    }

    @Synchronized
    private fun releaseRestoreStage() {
        try {
            recoverRestore(database.writableDatabase)
        } finally {
            restoreInProgress = false
        }
    }

    private fun insertRestoredLog(db: SQLiteDatabase, entry: StagedLog) {
        val log = entry.metadata
        val values =
            ContentValues().apply {
                put("id", log.id)
                put("started_at", log.startedAtMillis)
                put("zone_id", log.zoneId)
            }
        val note = entry.note
        if (note == null) {
            values.put("duration", log.durationMillis)
            values.put("state", if (log.interrupted) "interrupted" else "saved")
            db.insertOrThrow("voice_logs", null, values)
        } else {
            values.put("text", note.text())
            values.put("updated_at", log.updatedAtMillis)
            values.put("draft", log.draft)
            values.put("format_json", note.formatJson())
            values.put("legacy_updated_at", note.legacyUpdatedAt)
            db.insertOrThrow("text_logs", null, values)
            note.forEachChange { change -> insertChange(db, log.id, change) }
        }
    }

    private fun syncRestoreDirectory(directory: File) {
        FileChannel.open(directory.toPath(), StandardOpenOption.READ).use { it.force(true) }
    }

    private fun hasLocalRows(db: SQLiteDatabase): Boolean =
        db.rawQuery(
                "SELECT EXISTS(SELECT 1 FROM voice_logs) OR EXISTS(SELECT 1 FROM text_logs)",
                null,
            )
            .use { it.moveToFirst() && it.getInt(0) != 0 }

    private fun recoverRestore(db: SQLiteDatabase) {
        if (!restoreStage.exists()) return
        val journalMarker = File(files, RESTORE_PROMOTION_MARKER)
        val pendingMarker = File(restoreStage, RESTORE_PROMOTION_MARKER)
        if (
            !stagedRecordings.exists() &&
                pendingMarker.length() == 36L &&
                journalMarker.length() == 36L &&
                pendingMarker.readText() == journalMarker.readText()
        ) {
            if (hasLocalRows(db)) {
                check(journalMarker.delete()) { "Could not clear the recording restore marker." }
                syncRestoreDirectory(files)
            } else {
                check(files.renameTo(stagedRecordings)) {
                    "Could not roll back the interrupted restore."
                }
                syncRestoreDirectory(restoreStage)
                syncRestoreDirectory(context.filesDir)
            }
        }
        // Unmarked local recordings are preserved, including ambiguous staging left by older
        // builds.
        check(restoreStage.deleteRecursively()) {
            "Could not clear the completed restore staging area."
        }
    }

    fun audioFile(id: String): File = File(files, "$id.m4a")

    private fun complete(id: String, interrupted: Boolean): Boolean {
        val file = audioFile(id)
        val segments = RecordingSegments(file)
        segments.assemble()
        val duration = audioDuration(file)
        if (duration != null) {
            // Keep the pending row recoverable until the finished audio has been flushed.
            RandomAccessFile(file, "rw").use { it.fd.sync() }
        }
        val state =
            when {
                duration == null -> "failed"
                interrupted -> "interrupted"
                else -> "saved"
            }
        val affected =
            database.writableDatabase.update(
                "voice_logs",
                ContentValues().apply {
                    put("state", state)
                    if (duration != null) put("duration", duration)
                },
                "id = ? AND state = 'pending'",
                arrayOf(id),
            )
        if (affected == 1 && duration != null) segments.cleanUp()
        return affected == 1 && duration != null
    }

    private fun refresh() {
        feedVersion.value++
    }

    @Synchronized
    fun voiceSnapshot(): List<VoiceLog> {
        open()
        return database.readableDatabase
            .rawQuery(
                """
            SELECT id, started_at, duration, zone_id, state, trashed_at
            FROM voice_logs
            WHERE state IN ('saved', 'interrupted')
            ORDER BY started_at DESC, id DESC
            """
                    .trimIndent(),
                null,
            )
            .use { rows ->
                buildList {
                    while (rows.moveToNext()) {
                        add(
                            VoiceLog(
                                id = rows.getString(0),
                                startedAtMillis = rows.getLong(1),
                                durationMillis = rows.getLong(2),
                                zoneId = rows.getString(3),
                                interrupted = rows.getString(4) == "interrupted",
                                trashedAtMillis = if (rows.isNull(5)) null else rows.getLong(5),
                            )
                        )
                    }
                }
            }
    }

    @Synchronized
    fun journalSnapshot(): List<JournalEntry> {
        open()
        val textLogs =
            database.readableDatabase.rawQuery("SELECT $NOTE_COLUMNS FROM text_logs", null).use {
                rows ->
                buildList { while (rows.moveToNext()) add(rows.toNote()) }
            }
        return (voiceSnapshot() + textLogs).sortedWith(
            compareByDescending<JournalEntry> { it.startedAtMillis }.thenByDescending { it.id }
        )
    }

    private fun audioDuration(file: File): Long? {
        if (file.length() == 0L) return null
        val extractor = MediaExtractor()
        return try {
            extractor.setDataSource(file.absolutePath)
            val track =
                (0 until extractor.trackCount).firstOrNull { index ->
                    extractor
                        .getTrackFormat(index)
                        .getString(MediaFormat.KEY_MIME)
                        ?.startsWith("audio/") == true
                } ?: return null
            val format = extractor.getTrackFormat(track)
            if (!format.containsKey(MediaFormat.KEY_DURATION)) return null
            extractor.selectTrack(track)
            val durationMicros = format.getLong(MediaFormat.KEY_DURATION)
            if (
                durationMicros > 0 && extractor.readSampleData(ByteBuffer.allocate(16_384), 0) > 0
            ) {
                (durationMicros / 1_000).coerceAtLeast(1)
            } else {
                null
            }
        } catch (_: IOException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        } finally {
            extractor.release()
        }
    }

    private class VoiceDatabase(context: Context) :
        SQLiteOpenHelper(context, "activity-logger.db", null, 5) {
        override fun onConfigure(db: SQLiteDatabase) {
            db.setForeignKeyConstraintsEnabled(true)
        }

        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE voice_logs (
                    id TEXT PRIMARY KEY NOT NULL,
                    started_at INTEGER NOT NULL,
                    zone_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    duration INTEGER,
                    trashed_at INTEGER
                )
                """
                    .trimIndent()
            )
            createTextTable(db)
            upgradeNoteHistory(db)
            upgradeNoteProvenance(db)
            upgradeNoteChangeProvenance(db)
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            check(oldVersion in 1..4 && newVersion == 5) {
                "No safe migration from $oldVersion to $newVersion. The existing journal was kept."
            }
            if (oldVersion == 1) createTextTable(db)
            if (oldVersion < 3) upgradeNoteHistory(db)
            if (oldVersion < 4) upgradeNoteProvenance(db)
            if (oldVersion < 5) upgradeNoteChangeProvenance(db)
        }

        private fun upgradeNoteChangeProvenance(db: SQLiteDatabase) {
            db.execSQL("ALTER TABLE note_changes ADD COLUMN author_label TEXT")
            db.execSQL("ALTER TABLE note_changes ADD COLUMN author_client TEXT")
            db.execSQL("ALTER TABLE note_changes ADD COLUMN author_connection TEXT")
        }

        private fun upgradeNoteProvenance(db: SQLiteDatabase) {
            db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_label TEXT")
            db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_client TEXT")
            db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_connection TEXT")
            db.execSQL("ALTER TABLE text_logs ADD COLUMN accepted_at_ms INTEGER")
            db.execSQL("ALTER TABLE text_logs ADD COLUMN synced_revision INTEGER")
        }

        private fun upgradeNoteHistory(db: SQLiteDatabase) {
            db.execSQL("ALTER TABLE text_logs ADD COLUMN format_json TEXT NOT NULL DEFAULT ''")
            db.execSQL(
                "ALTER TABLE text_logs ADD COLUMN legacy_updated_at INTEGER NOT NULL DEFAULT 0"
            )
            db.execSQL(
                """
                CREATE TABLE note_changes (
                    note_id TEXT NOT NULL REFERENCES text_logs(id) ON DELETE CASCADE,
                    sequence INTEGER NOT NULL,
                    group_id INTEGER NOT NULL,
                    at_ms INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    offset INTEGER NOT NULL,
                    removed TEXT NOT NULL,
                    inserted TEXT NOT NULL,
                    gap_ms INTEGER,
                    PRIMARY KEY (note_id, sequence)
                )
                """
                    .trimIndent()
            )
            db.execSQL("UPDATE text_logs SET legacy_updated_at = 1")
            db.execSQL(
                """INSERT INTO note_changes(note_id, sequence, group_id, at_ms, kind, offset, removed, inserted, gap_ms)
                   SELECT id, 1, 1, updated_at, 'baseline', 0, '', text, NULL FROM text_logs"""
            )
            createFeedIndexes(db)
        }

        private fun createTextTable(db: SQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE text_logs (
                    id TEXT PRIMARY KEY NOT NULL,
                    started_at INTEGER NOT NULL,
                    zone_id TEXT NOT NULL,
                    trashed_at INTEGER,
                    text TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    draft INTEGER NOT NULL
                )
                """
                    .trimIndent()
            )
        }
    }

    companion object {
        private const val RESTORE_PROMOTION_MARKER = ".restore-promotion"
        private const val NOTE_COLUMNS =
            "id, started_at, zone_id, trashed_at, text, updated_at, draft, format_json, legacy_updated_at, created_by_label, created_by_client, created_by_connection, accepted_at_ms, synced_revision"
        private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,128}")
        const val TRASH_WINDOW_MILLIS = 24 * 60 * 60 * 1_000L

        fun trashCutoff(now: Long) = now - TRASH_WINDOW_MILLIS

        fun get(context: Context): VoiceHistory =
            (context.applicationContext as ActivityLoggerApplication).voiceHistory
    }
}
