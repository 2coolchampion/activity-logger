package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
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
                        val existingNote = queryNote(db, "WHERE $selection", bindings)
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
                                stage.hasRecordedDeletion(db, id)
                        ) {
                            // Cloud sync permanently retires deleted note IDs. Restore under a
                            // fresh ID so
                            // the restored note and future edits sync cleanly instead of colliding
                            // with the tombstone.
                            val changes = readNoteChanges(db, id) { it.toList() }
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
                                    migrationNote(db, id),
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
        require(journalLogId.matches(recording.id))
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

    @Synchronized
    fun noteChanges(id: String): List<NoteChange> {
        open()
        return readNoteChanges(database.readableDatabase, id) { it.toList() }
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
        val edit =
            synchronized(this) {
                open()
                saveNoteEdit(
                        database.writableDatabase,
                        migrationStage,
                        editor,
                        publishDraft,
                        atMillis,
                        burstGapMillis,
                    )
                    .also { if (it.saved.note != null) refresh() }
            }
        if (edit.outboxChanged)
            runCatching { onMigrationOutboxChanged?.invoke(this) }
                .onFailure { Log.w("VoiceHistory", "Could not schedule saved note for sync", it) }
        return edit.saved
    }

    private fun localOutbox(db: SQLiteDatabase): MigrationStageStore? =
        migrationStage?.takeIf { it.active(db) }

    @Synchronized
    fun applyPulledChanges(expectedCursor: String?, page: SyncedChangesPage): Int {
        val stage = checkNotNull(migrationStage)
        open()
        val result =
            applyJournalPull(
                database.writableDatabase,
                stage,
                expectedCursor,
                page,
                burstGapMillis(),
            )
        if (result.applied > 0 || result.revisionChanged) refresh()
        return result.applied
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
                buildList { while (rows.moveToNext()) add(migrationNote(db, rows.toNote())) }
            }

    private fun migrationNote(db: SQLiteDatabase, id: String): MigrationNote? =
        queryNote(db, "WHERE id = ?", arrayOf(id))
            ?.takeUnless { it.draft || it.trashedAtMillis != null }
            ?.let { migrationNote(db, it) }

    private fun migrationNote(db: SQLiteDatabase, note: TextLog) =
        MigrationNote(note, readNoteChanges(db, note.id) { it.toList() })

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
                            readNoteChanges(database.readableDatabase, entry.id) {
                                fingerprint(entry.toBackupLog(), it)
                            },
                        )
                    }
                }
        }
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
            require(journalLogId.matches(log.id) && ids.add(log.id)) {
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
                            stage.record(db, id, checkNotNull(migrationNote(db, id)))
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

    companion object {
        private const val RESTORE_PROMOTION_MARKER = ".restore-promotion"
        const val TRASH_WINDOW_MILLIS = 24 * 60 * 60 * 1_000L

        fun trashCutoff(now: Long) = now - TRASH_WINDOW_MILLIS

        fun get(context: Context): VoiceHistory =
            (context.applicationContext as ActivityLoggerApplication).voiceHistory
    }
}
