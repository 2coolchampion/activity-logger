package io.github.twocoolchampion.activitylogger

import java.util.UUID
import org.json.JSONObject

internal data class ReplacementEnrollment(
    val connection: FixtureConnection,
    val installationId: String,
    val journalId: String,
    val journalName: String,
)

internal data class AcceptedText(val id: String, val revision: Long, val note: MigrationNote?)

internal class ReplacementSnapshot private constructor(val notes: List<AcceptedText>, val cursor: String) {
    companion object {
        fun verify(response: JSONObject, journalId: String): ReplacementSnapshot {
            val payload = response.get("payload") as String
            require(sha256(payload.byteInputStream()) == response.get("digest")) { "The snapshot checksum differs." }
            val snapshot = JSONObject(payload)
            require(snapshot.get("journalId") == journalId) { "The snapshot belongs to a different journal." }
            val active = snapshot.acceptedTexts("notes")
            val retired = snapshot.acceptedTexts("retired")
            val notes = active + retired
            require(active.all { it.note != null } && retired.all { it.note == null })
            require(notes.mapTo(mutableSetOf()) { it.id }.size == notes.size) { "The snapshot repeats a note." }
            return ReplacementSnapshot(notes, (snapshot.get("cursor") as String).fixtureUuid())
        }
    }
}

internal data class ReplacementPage(val notes: List<AcceptedText>, val cursor: String, val more: Boolean) {
    companion object {
        fun read(response: JSONObject, after: String): ReplacementPage {
            val notes = response.acceptedTexts("changes")
            val checkpoint = (response.get("cursor") as String).fixtureUuid()
            val more = response.get("more") as Boolean
            require(if (notes.isEmpty()) !more && after == checkpoint else checkpoint != after)
            return ReplacementPage(notes, checkpoint, more)
        }
    }
}

internal fun String.fixtureUuid(): String = also { require(UUID.fromString(it).toString() == it) }

private val safeNoteId = Regex("[A-Za-z0-9_-]{1,128}")

private fun JSONObject.acceptedTexts(field: String): List<AcceptedText> {
    val items = getJSONArray(field)
    return List(items.length()) { index ->
        val item = items.getJSONObject(index)
        val id = item.get("noteId") as String
        val revision = item.getLong("revision")
        require(safeNoteId.matches(id) && revision > 0) { "The fixture reported an invalid accepted note." }
        val note = if (item.opt("deleted") == true) {
            require(!item.has("migration") && !item.has("text"))
            null
        } else {
            val payload = item.getJSONObject("migration")
            require(payload.get("id") == id && payload.get("text") == item.get("text"))
            val log = TextLog(
                id, payload.getLong("created_at_ms"), payload.get("zone_id_at_capture") as String, null,
                payload.get("text") as String, payload.getLong("updated_at_ms"), false,
                payload.get("formatting") as String, payload.get("legacy_saved_time") as Boolean,
            )
            val changes = payload.getJSONArray("history")
            verifyMigrationNote(MigrationNote(log, List(changes.length()) { changes.getJSONObject(it).backupNoteChange() }))
        }
        AcceptedText(id, revision, note)
    }
}
