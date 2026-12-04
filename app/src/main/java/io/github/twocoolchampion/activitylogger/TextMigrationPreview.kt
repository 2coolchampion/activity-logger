package io.github.twocoolchampion.activitylogger

import java.time.ZoneId
import org.json.JSONArray
import org.json.JSONObject

internal data class MigrationNote(val log: TextLog, val changes: List<NoteChange>)

internal data class TextMigrationPreview(val checkpointId: String, val notes: List<MigrationNote>)

/** A point-in-time copy of saved text. Verification never queries the live journal. */
internal class TextMigrationCheckpoint(private val saved: List<MigrationNote>) {
    fun preview(copy: (List<MigrationNote>) -> List<MigrationNote> = { it }): TextMigrationPreview {
        val candidate = copy(saved.map { it.copy(changes = it.changes.toList()) })
        val byId = candidate.associateBy { it.log.id }
        require(byId.size == candidate.size) { "The preview contains duplicate note IDs." }
        require(byId.keys == saved.mapTo(mutableSetOf()) { it.log.id }) {
            "The preview is missing notes or contains unexpected IDs."
        }

        val ordered = saved.map { expected ->
            val note = byId.getValue(expected.log.id)
            val log = note.log
            require(log.startedAtMillis >= 0 && log.updatedAtMillis >= 0) { "A note has an invalid timestamp." }
            require(runCatching { ZoneId.of(log.zoneId) }.isSuccess) {
                "A note has an invalid capture time zone."
            }
            NoteFormatting.validate(log.formatJson, log.text)
            val replay = BackupHistoryVerifier()
            note.changes.forEach(replay::append)
            require(replay.finish(log.text, log.updatedAtMillis) == log.legacyUpdatedAt) {
                "A note's recorded save-time meaning differs from its history."
            }
            require(note == expected) { "A preview note differs from the saved checkpoint." }
            note
        }
        val manifest = JSONArray().apply {
            ordered.forEach { note ->
                val log = note.log
                put(JSONObject()
                    .put("id", log.id)
                    .put("text", log.text)
                    .put("formatting", log.formatJson)
                    .put("created_at_ms", log.startedAtMillis)
                    .put("updated_at_ms", log.updatedAtMillis)
                    .put("legacy_saved_time", log.legacyUpdatedAt)
                    .put("zone_id_at_capture", log.zoneId)
                    .put("history", JSONArray().apply { note.changes.forEach { put(it.backupJson()) } }))
            }
        }
        return TextMigrationPreview(sha256(manifest.toString().byteInputStream()), ordered)
    }

}
