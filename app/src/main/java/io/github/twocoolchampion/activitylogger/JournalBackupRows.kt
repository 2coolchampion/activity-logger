package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase

internal fun JournalEntry.toBackupLog(): BackupLog =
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

internal fun insertRestoredLog(db: SQLiteDatabase, entry: StagedLog) {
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
