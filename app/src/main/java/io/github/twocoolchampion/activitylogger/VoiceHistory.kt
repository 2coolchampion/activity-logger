package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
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
import kotlinx.coroutines.flow.asStateFlow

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
) : JournalEntry

internal class VoiceHistory(context: Context, private val waveforms: VoiceWaveforms? = null) {
    private val files = File(context.filesDir, "recordings")
    private val restoreStage = File(context.filesDir, "pending-journal-restore")
    private val database = VoiceDatabase(context)
    private val mutableEntries = MutableStateFlow<List<VoiceLog>>(emptyList())
    private val mutableJournalEntries = MutableStateFlow<List<JournalEntry>>(emptyList())
    private var opened = false
    private val pendingRecovery = mutableSetOf<String>()

    val entries = mutableEntries.asStateFlow()
    val journalEntries = mutableJournalEntries.asStateFlow()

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
        return journalEntries.value.filterIsInstance<TextLog>().firstOrNull { it.draft && it.trashedAtMillis == null }
    }

    @Synchronized
    fun saveNote(editor: NoteEditor, done: Boolean): Boolean {
        require(editor.text.toByteArray().size <= MAX_NOTE_UTF8_BYTES) { "This note exceeds the size limit." }
        open()
        val db = database.writableDatabase
        val prior = journalEntries.value.firstOrNull { it.id == editor.id } as? TextLog
        // Ignore a delayed save if another surface already moved this note to Trash.
        if (prior?.trashedAtMillis != null) return false
        val hasText = editor.text.isNotBlank() && editor.text != editor.unsavedSeed
        if (!hasText) {
            if (editor.draft) {
                db.delete("text_logs", "id = ? AND draft = 1 AND trashed_at IS NULL", arrayOf(editor.id))
            }
        } else {
            val values = ContentValues().apply {
                put("text", editor.text)
                put("updated_at", System.currentTimeMillis())
                put("draft", editor.draft && !done)
            }
            if (prior == null) {
                values.put("id", editor.id)
                values.put("started_at", editor.startedAtMillis)
                values.put("zone_id", editor.zoneId)
                db.insertOrThrow("text_logs", null, values)
            } else {
                db.update("text_logs", values, "id = ? AND trashed_at IS NULL", arrayOf(editor.id))
            }
        }
        refresh()
        return hasText
    }

    @Synchronized
    fun backupEntries(): List<BackupLog> {
        open()
        return journalEntries.value.filter { it.trashedAtMillis == null }.map { entry ->
            when (entry) {
                is VoiceLog -> BackupLog(
                    id = entry.id,
                    startedAtMillis = entry.startedAtMillis,
                    zoneId = entry.zoneId,
                    durationMillis = entry.durationMillis,
                    interrupted = entry.interrupted,
                )
                is TextLog -> BackupLog(
                    id = entry.id,
                    startedAtMillis = entry.startedAtMillis,
                    zoneId = entry.zoneId,
                    text = entry.text,
                    updatedAtMillis = entry.updatedAtMillis,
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
                    require(entry.text.isNotBlank() && entry.durationMillis == null) { "A note has invalid metadata." }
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
            values.put("draft", false)
            db.insertOrThrow("text_logs", null, values)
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
        mutableEntries.value = database.readableDatabase.rawQuery(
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
        refreshJournal()
    }

    private fun refreshJournal() {
        val textLogs = database.readableDatabase.rawQuery(
            "SELECT id, started_at, zone_id, trashed_at, text, updated_at, draft FROM text_logs",
            null,
        ).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    add(TextLog(
                        id = rows.getString(0),
                        startedAtMillis = rows.getLong(1),
                        zoneId = rows.getString(2),
                        trashedAtMillis = if (rows.isNull(3)) null else rows.getLong(3),
                        text = rows.getString(4),
                        updatedAtMillis = rows.getLong(5),
                        draft = rows.getInt(6) != 0,
                    ))
                }
            }
        }
        mutableJournalEntries.value = (mutableEntries.value + textLogs)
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

    private class VoiceDatabase(context: Context) : SQLiteOpenHelper(context, "activity-logger.db", null, 2) {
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
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            if (oldVersion == 1 && newVersion == 2) {
                createTextTable(db)
            } else {
                error("No safe migration from $oldVersion to $newVersion. The existing journal was kept.")
            }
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
        private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,128}")
        const val TRASH_WINDOW_MILLIS = 24 * 60 * 60 * 1_000L

        fun trashCutoff(now: Long) = now - TRASH_WINDOW_MILLIS

        fun get(context: Context): VoiceHistory =
            (context.applicationContext as ActivityLoggerApplication).voiceHistory
    }
}
