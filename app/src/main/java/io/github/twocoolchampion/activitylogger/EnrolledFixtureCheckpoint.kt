package io.github.twocoolchampion.activitylogger

import java.util.UUID
import org.json.JSONObject

internal data class AcceptedFixtureEntry(val id: String, val revision: Int, val note: MigrationNote?)

internal data class VerifiedFixtureCheckpoint(
    val cursor: String,
    val entries: List<AcceptedFixtureEntry>,
)

internal data class EnrolledFixtureCheckpoint(
    val cursor: String,
    val accepted: Map<String, TextLog>,
    val retired: Set<String>,
)

/** Reads the current activated fixture under its disposable journal credential. */
internal class EnrolledFixtureReader(connection: FixtureConnection) {
    private val client = FixtureSyncClient(connection)

    fun verifiedCheckpoint(): VerifiedFixtureCheckpoint {
        val snapshot = client.readEnrolledSnapshot()
        val entries = linkedMapOf<String, AcceptedFixtureEntry>()
        for ((key, deleted) in listOf("notes" to false, "retired" to true)) {
            for (record in snapshot.rows(key)) {
                val entry = record.acceptedEntry()
                require((entry.note == null) == deleted && entries.put(entry.id, entry) == null)
            }
        }
        var cursor = snapshot.checkpointCursor()
        do {
            val page = client.readEnrolledPage(cursor)
            val changes = page.rows("changes")
            val nextCursor = page.checkpointCursor()
            val more = page.getBoolean("more")
            require(if (changes.isEmpty()) !more && nextCursor == cursor else nextCursor != cursor)
            for (record in changes) {
                val entry = record.acceptedEntry()
                val prior = entries[entry.id]
                require(prior == null || prior.note != null) { "A retired fixture note reappeared." }
                require(entry.revision == (prior?.revision ?: 0) + 1) { "A fixture revision is missing." }
                entries[entry.id] = entry
            }
            cursor = nextCursor
        } while (more)
        return VerifiedFixtureCheckpoint(cursor, entries.values.toList())
    }

    private fun JSONObject.acceptedEntry(): AcceptedFixtureEntry {
        val id = getString("noteId")
        val revision = getInt("revision")
        require(Regex("[a-zA-Z0-9_-]{1,128}").matches(id) && revision > 0) { "Invalid fixture note identity." }
        if (optBoolean("deleted")) return AcceptedFixtureEntry(id, revision, null)
        val payload = getJSONObject("migration")
        val text = getString("text")
        val style = payload.getString("formatting")
        require(payload.getString("id") == id && payload.getString("text") == text)
        require(text.toByteArray().size <= MAX_NOTE_UTF8_BYTES && style.toByteArray().size <= MAX_NOTE_UTF8_BYTES)
        val note = MigrationNote(
            TextLog(
                id = id,
                startedAtMillis = payload.getLong("created_at_ms"),
                zoneId = payload.getString("zone_id_at_capture"),
                trashedAtMillis = null,
                text = text,
                updatedAtMillis = payload.getLong("updated_at_ms"),
                draft = false,
                formatJson = style,
                legacyUpdatedAt = payload.getBoolean("legacy_saved_time"),
            ),
            payload.rows("history").map { it.backupNoteChange() },
        )
        TextMigrationCheckpoint(listOf(note)).preview()
        return AcceptedFixtureEntry(id, revision, note)
    }

    private fun JSONObject.rows(key: String): List<JSONObject> = getJSONArray(key).let { rows ->
        List(rows.length()) { rows.getJSONObject(it) }
    }

    private fun JSONObject.checkpointCursor(): String = getString("cursor").also {
        require(UUID.fromString(it).toString() == it) { "Invalid fixture checkpoint." }
    }
}
