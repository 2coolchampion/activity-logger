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
import java.time.ZoneId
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
) : JournalEntry

internal class VoiceHistory(private val context: Context, private val waveforms: VoiceWaveforms? = null) {
    private val files = File(context.filesDir, "recordings")
    private val restoreStage = File(context.filesDir, "pending-journal-restore")
    private val database = VoiceDatabase(context)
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
            recoverRestore(database.writableDatabase)
            cleanDiscarded(database.writableDatabase)
            database.writableDatabase.rawQuery("SELECT id FROM voice_logs WHERE state = 'pending'", null).use { rows ->
                while (rows.moveToNext()) pendingRecovery.add(rows.getString(0))
            }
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
    fun begin(id: String): File {
        open()
        if (!files.isDirectory && !files.mkdirs()) {
            throw IOException("Cannot create the recordings directory")
        }
        database.writableDatabase.insertOrThrow("voice_logs", null, ContentValues().apply {
            put("id", id)
            put("started_at", System.currentTimeMillis())
            put("zone_id", ZoneId.systemDefault().id)
            put("state", "pending")
        })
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

    @Synchronized
    fun moveToTrash(ids: Set<String>, now: Long): Set<String> = changeTrash(
        ids, ContentValues().apply { put("trashed_at", now) }, "trashed_at IS NULL", emptyArray(),
    )

    fun restore(id: String, now: Long) {
        restore(setOf(id), now)
    }

    @Synchronized
    fun restore(ids: Set<String>, now: Long): Set<String> = changeTrash(
        ids, ContentValues().apply { putNull("trashed_at") }, "trashed_at > ?", arrayOf(trashCutoff(now).toString()),
    )

    private fun changeTrash(
        ids: Set<String>, values: ContentValues, condition: String, args: Array<String>,
    ): Set<String> {
        val db = database.writableDatabase
        val affected = mutableSetOf<String>()
        db.beginTransaction()
        try {
            for (id in ids) {
                val selection = "id = ? AND $condition"
                val bindings = arrayOf(id, *args)
                val voice = db.update("voice_logs", values, "$selection AND state IN ('saved', 'interrupted')", bindings)
                val note = db.update("text_logs", values, selection, bindings)
                if (voice + note > 0) affected.add(id)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        refresh()
        return affected
    }

    @Synchronized
    fun discardPending(id: String) {
        val db = database.writableDatabase
        val marked = db.update(
            "voice_logs", ContentValues().apply { put("state", "discarded") },
            "id = ? AND state = 'pending'", arrayOf(id),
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
                    "voice_logs", state, "id = ? AND trashed_at IS NOT NULL AND state IN ('saved', 'interrupted')", args,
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
        val discarded = db.rawQuery("SELECT id FROM voice_logs WHERE state = 'discarded'", null).use { rows ->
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
                Log.w("VoiceHistory", "Could not remove discarded recording files. Cleanup can retry on launch.")
            }
        }
    }

    @Synchronized
    fun latestDraft(): TextLog? {
        open()
        return queryNote("WHERE draft = 1 AND trashed_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 1")
    }

    @Synchronized
    fun getNote(id: String): TextLog? {
        open()
        return queryNote("WHERE id = ?", arrayOf(id))
    }

    private fun queryNote(clause: String, args: Array<String>? = null): TextLog? =
        database.readableDatabase.rawQuery("SELECT $NOTE_COLUMNS FROM text_logs $clause", args).use { rows ->
            if (rows.moveToFirst()) rows.toNote() else null
        }

    private fun Cursor.toNote() = TextLog(
        id = getString(0), startedAtMillis = getLong(1), zoneId = getString(2),
        trashedAtMillis = if (isNull(3)) null else getLong(3),
        text = getString(4), updatedAtMillis = getLong(5), draft = getInt(6) != 0,
        formatJson = getString(7), legacyUpdatedAt = getInt(8) != 0,
    )

    @Synchronized
    fun noteChanges(id: String): List<NoteChange> {
        open()
        return database.readableDatabase.rawQuery(
            """SELECT sequence, group_id, at_ms, kind, offset, removed, inserted, gap_ms
               FROM note_changes WHERE note_id = ? ORDER BY sequence""",
            arrayOf(id),
        ).use { rows ->
            buildList {
                while (rows.moveToNext()) add(NoteChange(
                    rows.getInt(0), rows.getInt(1), rows.getLong(2), rows.getString(3),
                    rows.getInt(4), rows.getString(5), rows.getString(6),
                    if (rows.isNull(7)) null else rows.getLong(7),
                ))
            }
        }
    }

    @Synchronized
    fun saveNote(
        editor: NoteEditor,
        done: Boolean,
        atMillis: Long = editor.editedAtMillis ?: System.currentTimeMillis(),
        burstGapMillis: Long = burstGapMillis(),
    ): Boolean {
        require(editor.text.toByteArray().size <= MAX_NOTE_UTF8_BYTES) { "This note exceeds the size limit." }
        require(editor.formatJson.toByteArray().size <= MAX_NOTE_UTF8_BYTES) { "This note's formatting exceeds the size limit." }
        require(burstGapMillis > 0)
        open()
        val db = database.writableDatabase
        // Update the document and append its edit in one transaction, even across database connections.
        db.beginTransaction()
        try {
            val prior = queryNote("WHERE id = ?", arrayOf(editor.id))
            if (prior?.trashedAtMillis != null) return false
            if (prior == null && (editor.text.isBlank() || editor.text == editor.unsavedSeed)) return false
            val draft = editor.draft && !done
            val contentChanged = editor.text != prior?.text
            if (prior != null && !contentChanged && prior.formatJson == editor.formatJson && draft == prior.draft) return true
            val values = ContentValues().apply {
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
                db.update("text_logs", values, "id = ?", arrayOf(editor.id))
            }
            if (contentChanged) {
                val delta = TextDelta.between(prior?.text.orEmpty(), editor.text, editor.editOffset, editor.editRemovedCount)
                appendChange(db, editor.id, atMillis, burstGapMillis, delta)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        refresh()
        return true
    }

    private fun appendChange(db: SQLiteDatabase, id: String, time: Long, gap: Long, delta: TextDelta) {
        val change = db.rawQuery(
            "SELECT sequence, group_id, kind, at_ms FROM note_changes WHERE note_id = ? ORDER BY sequence DESC LIMIT 1",
            arrayOf(id),
        ).use { last ->
            val exists = last.moveToFirst()
            val sequence = if (exists) last.getInt(0) + 1 else 1
            val continuesGroup = exists && delta.kind == last.getString(2) &&
                time >= last.getLong(3) && time - last.getLong(3) < gap
            NoteChange(
                sequence, if (continuesGroup) last.getInt(1) else sequence, time,
                delta.kind, delta.offset, delta.removed, delta.inserted, gap,
            )
        }
        insertChange(db, id, change)
    }

    private fun insertChange(db: SQLiteDatabase, id: String, change: NoteChange) {
        db.insertOrThrow("note_changes", null, ContentValues().apply {
            put("note_id", id)
            put("sequence", change.sequence)
            put("group_id", change.groupId)
            put("at_ms", change.atMillis)
            put("kind", change.kind)
            put("offset", change.offset)
            put("removed", change.removed)
            put("inserted", change.inserted)
            put("gap_ms", change.gapMillis)
        })
    }

    @Synchronized
    fun backupEntries(): List<BackupLog> {
        open()
        return journalSnapshot().filter { it.trashedAtMillis == null }.map { entry ->
            when (entry) {
                is VoiceLog -> BackupLog(
                    id = entry.id, startedAtMillis = entry.startedAtMillis, zoneId = entry.zoneId,
                    durationMillis = entry.durationMillis, interrupted = entry.interrupted,
                )
                is TextLog -> BackupLog(
                    id = entry.id, startedAtMillis = entry.startedAtMillis, zoneId = entry.zoneId,
                    text = entry.text, updatedAtMillis = entry.updatedAtMillis,
                    formatJson = entry.formatJson, changes = noteChanges(entry.id), draft = entry.draft,
                )
            }
        }
    }

    @Synchronized
    fun restoreBackup(logs: List<BackupLog>, stagedAudio: File) {
        open()
        val db = database.writableDatabase
        check(!hasLocalRows(db) && (!files.exists() || files.list()?.isEmpty() == true)) {
            "Restore requires an empty journal. Existing local files and logs were kept."
        }
        require(logs.all { SAFE_ID.matches(it.id) } && logs.distinctBy { it.id }.size == logs.size) {
            "The backup has invalid or duplicate log identifiers."
        }
        if (logs.isEmpty()) return

        val incoming = File(restoreStage, "recordings")
        check(incoming.mkdirs()) { "Could not stage the restore." }
        try {
            for (entry in logs) {
                if (entry.text == null) {
                    require(entry.durationMillis != null && entry.durationMillis > 0) { "A recording has invalid metadata." }
                    val source = File(stagedAudio, "${entry.id}.m4a")
                    check(source.isFile && source.length() > 0) { "A recording is missing from the restore." }
                    val destination = File(incoming, source.name)
                    FileOutputStream(destination).use { output ->
                        source.inputStream().use { input -> input.copyTo(output) }
                        output.fd.sync()
                    }
                } else {
                    require((entry.changes.isNotEmpty() || entry.text.isNotBlank()) && entry.durationMillis == null) { "A note has invalid metadata." }
                    require(entry.formatJson.toByteArray().size <= MAX_NOTE_UTF8_BYTES) { "Note formatting exceeds the size limit." }
                    require(entry.text.toByteArray().size <= MAX_NOTE_UTF8_BYTES) { "A note exceeds the size limit." }
                }
            }

            db.beginTransaction()
            try {
                check(!hasLocalRows(db)) { "Restore requires an empty journal." }
                for (entry in logs) insertRestoredLog(db, entry)
                if (files.exists()) check(files.delete()) { "The recordings directory is in use." }
                check(incoming.renameTo(files)) { "Could not activate the restored recordings." }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        } finally {
            recoverRestore(db)
        }
        refresh()
    }

    private fun insertRestoredLog(db: SQLiteDatabase, entry: BackupLog) {
        val values = ContentValues().apply {
            put("id", entry.id)
            put("started_at", entry.startedAtMillis)
            put("zone_id", entry.zoneId)
        }
        val text = entry.text
        if (text == null) {
            values.put("duration", entry.durationMillis)
            values.put("state", if (entry.interrupted) "interrupted" else "saved")
            db.insertOrThrow("voice_logs", null, values)
        } else {
            values.put("text", text)
            values.put("updated_at", entry.updatedAtMillis)
            val changes = entry.changes.ifEmpty { listOf(NoteChange.baseline(text, entry.updatedAtMillis)) }
            values.put("draft", entry.draft)
            values.put("format_json", entry.formatJson)
            values.put("legacy_updated_at", changes.last().kind == "baseline")
            db.insertOrThrow("text_logs", null, values)
            changes.forEach { insertChange(db, entry.id, it) }
        }
    }

    private fun hasLocalRows(db: SQLiteDatabase): Boolean =
        db.rawQuery("SELECT EXISTS(SELECT 1 FROM voice_logs) OR EXISTS(SELECT 1 FROM text_logs)", null)
            .use { it.moveToFirst() && it.getInt(0) != 0 }

    private fun recoverRestore(db: SQLiteDatabase) {
        if (!restoreStage.exists()) return
        // After an interrupted transaction, reclaim only the imported folder, before capture can restart.
        // The staged folder is gone only if it was promoted. Existing journals never enter this path.
        val incoming = File(restoreStage, "recordings")
        if (!incoming.exists() && files.exists() && !hasLocalRows(db)) {
            check(files.renameTo(incoming)) { "Could not roll back the interrupted restore." }
        }
        check(restoreStage.deleteRecursively()) { "Could not clear the completed restore staging area." }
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
        val state = when {
            duration == null -> "failed"
            interrupted -> "interrupted"
            else -> "saved"
        }
        val affected = database.writableDatabase.update(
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
        return database.readableDatabase.rawQuery(
            """
            SELECT id, started_at, duration, zone_id, state, trashed_at
            FROM voice_logs
            WHERE state IN ('saved', 'interrupted')
            ORDER BY started_at DESC, id DESC
            """.trimIndent(),
            null,
        ).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    add(VoiceLog(
                        id = rows.getString(0),
                        startedAtMillis = rows.getLong(1),
                        durationMillis = rows.getLong(2),
                        zoneId = rows.getString(3),
                        interrupted = rows.getString(4) == "interrupted",
                        trashedAtMillis = if (rows.isNull(5)) null else rows.getLong(5),
                    ))
                }
            }
        }
    }

    @Synchronized
    fun journalSnapshot(): List<JournalEntry> {
        open()
        val textLogs = database.readableDatabase.rawQuery("SELECT $NOTE_COLUMNS FROM text_logs", null).use { rows ->
            buildList { while (rows.moveToNext()) add(rows.toNote()) }
        }
        return (voiceSnapshot() + textLogs)
            .sortedWith(compareByDescending<JournalEntry> { it.startedAtMillis }.thenByDescending { it.id })
    }

    private fun audioDuration(file: File): Long? {
        if (file.length() == 0L) return null
        val extractor = MediaExtractor()
        return try {
            extractor.setDataSource(file.absolutePath)
            val track = (0 until extractor.trackCount).firstOrNull { index ->
                extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            } ?: return null
            val format = extractor.getTrackFormat(track)
            if (!format.containsKey(MediaFormat.KEY_DURATION)) return null
            extractor.selectTrack(track)
            val durationMicros = format.getLong(MediaFormat.KEY_DURATION)
            if (durationMicros > 0 && extractor.readSampleData(ByteBuffer.allocate(16_384), 0) > 0) {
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

    private class VoiceDatabase(context: Context) : SQLiteOpenHelper(context, "activity-logger.db", null, 3) {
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
                """.trimIndent(),
            )
            createTextTable(db)
            upgradeNoteHistory(db)
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            check(oldVersion in 1..2 && newVersion == 3) {
                "No safe migration from $oldVersion to $newVersion. The existing journal was kept."
            }
            if (oldVersion == 1) createTextTable(db)
            upgradeNoteHistory(db)
        }

        private fun upgradeNoteHistory(db: SQLiteDatabase) {
            db.execSQL("ALTER TABLE text_logs ADD COLUMN format_json TEXT NOT NULL DEFAULT ''")
            db.execSQL("ALTER TABLE text_logs ADD COLUMN legacy_updated_at INTEGER NOT NULL DEFAULT 0")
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
                """.trimIndent(),
            )
            db.execSQL("UPDATE text_logs SET legacy_updated_at = 1")
            db.execSQL(
                """INSERT INTO note_changes(note_id, sequence, group_id, at_ms, kind, offset, removed, inserted, gap_ms)
                   SELECT id, 1, 1, updated_at, 'baseline', 0, '', text, NULL FROM text_logs""",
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
                """.trimIndent(),
            )
        }
    }

    companion object {
        private const val NOTE_COLUMNS = "id, started_at, zone_id, trashed_at, text, updated_at, draft, format_json, legacy_updated_at"
        private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,128}")
        const val TRASH_WINDOW_MILLIS = 24 * 60 * 60 * 1_000L

        fun trashCutoff(now: Long) = now - TRASH_WINDOW_MILLIS

        fun get(context: Context): VoiceHistory =
            (context.applicationContext as ActivityLoggerApplication).voiceHistory
    }
}
