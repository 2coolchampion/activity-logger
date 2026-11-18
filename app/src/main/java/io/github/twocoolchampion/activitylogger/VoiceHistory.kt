package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.media.MediaExtractor
import android.media.MediaFormat
import android.util.Log
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.time.ZoneId
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal data class VoiceLog(
    val id: String,
    val startedAtMillis: Long,
    val durationMillis: Long,
    val zoneId: String,
    val interrupted: Boolean,
    val trashedAtMillis: Long?,
)

internal class VoiceHistory(context: Context) {
    private val files = File(context.filesDir, "recordings")
    private val database = VoiceDatabase(context)
    private val mutableEntries = MutableStateFlow<List<VoiceLog>>(emptyList())
    private var opened = false
    private val pendingRecovery = mutableSetOf<String>()

    val entries = mutableEntries.asStateFlow()

    @Synchronized
    fun open() {
        if (opened && pendingRecovery.isEmpty()) return
        if (!opened) {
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

    @Synchronized
    fun moveToTrash(id: String, now: Long) {
        database.writableDatabase.update(
            "voice_logs",
            ContentValues().apply { put("trashed_at", now) },
            "id = ? AND state IN ('saved', 'interrupted') AND trashed_at IS NULL",
            arrayOf(id),
        )
        refresh()
    }

    @Synchronized
    fun restore(id: String, now: Long) {
        database.writableDatabase.update(
            "voice_logs",
            ContentValues().apply { putNull("trashed_at") },
            "id = ? AND trashed_at > ?",
            arrayOf(id, trashCutoff(now).toString()),
        )
        refresh()
    }

    fun audioFile(id: String): File = File(files, "$id.m4a")

    private fun complete(id: String, interrupted: Boolean): Boolean {
        val file = audioFile(id)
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

    private class VoiceDatabase(context: Context) : SQLiteOpenHelper(context, "activity-logger.db", null, 1) {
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
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            error("No migration from $oldVersion to $newVersion")
        }
    }

    companion object {
        const val TRASH_WINDOW_MILLIS = 24 * 60 * 60 * 1_000L

        fun trashCutoff(now: Long) = now - TRASH_WINDOW_MILLIS

        fun get(context: Context): VoiceHistory =
            (context.applicationContext as ActivityLoggerApplication).voiceHistory
    }
}
