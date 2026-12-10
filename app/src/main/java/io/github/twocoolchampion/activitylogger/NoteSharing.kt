package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal const val PRODUCTION_ORIGIN =
    "https://activity-logger-agent-access.franvidicek.workers.dev"
private const val SHARING_URL = "$PRODUCTION_ORIGIN/sharing/notes"
internal const val MAX_SHARED_NOTES_PER_BATCH = 25
private const val MAX_SHARE_BYTES = 4 * 1024 * 1024
internal val ownerCodePattern = Regex("[a-f0-9]{64}")
private val sharedNoteId = Regex("phone-[A-Za-z0-9_-]{1,128}")

internal data class PublishedNote(val id: String, val createdAtMillis: Long, val preview: String)

internal data class PublishedNotePage(val notes: List<PublishedNote>, val next: String?)

internal class NoteSharingFailure(message: String) : IOException(message)

internal class NoteSharing {
    // Keep the owner credential in memory for this journal session.
    @Volatile
    var ownerCode = ""
        private set

    suspend fun share(notes: List<TextLog>, code: String) =
        withContext(Dispatchers.IO) {
            require(notes.size in 1..MAX_SHARED_NOTES_PER_BATCH)
            if (notes.sumOf { it.text.toByteArray().size } > MAX_SHARE_BYTES) {
                throw NoteSharingFailure("Share fewer notes at a time.")
            }
            val items = JSONArray()
            for (note in notes) {
                val id = "phone-${note.id}"
                if (!sharedNoteId.matches(id) || '\u0000' in note.text) {
                    throw NoteSharingFailure(
                        "One of these notes contains data that can’t be shared."
                    )
                }
                items.put(
                    JSONObject().apply {
                        put("id", id)
                        put("created_at_ms", note.startedAtMillis)
                        put("capture_zone", note.zoneId)
                        put(
                            "edited_at_ms",
                            if (note.legacyUpdatedAt) JSONObject.NULL else note.updatedAtMillis,
                        )
                        put(
                            "legacy_saved_at_ms",
                            if (note.legacyUpdatedAt) note.updatedAtMillis else JSONObject.NULL,
                        )
                        put("body", note.text)
                    }
                )
            }
            val body = JSONObject().put("notes", items).toString().toByteArray()
            if (body.size > MAX_SHARE_BYTES)
                throw NoteSharingFailure("Share fewer notes at a time.")
            request("PUT", code, body = body)
        }

    suspend fun list(code: String, after: String? = null): PublishedNotePage =
        withContext(Dispatchers.IO) {
            require(after == null || sharedNoteId.matches(after))
            val body =
                JSONObject(request("GET", code, suffix = after?.let { "?after=$it" }.orEmpty()))
            val items = body.getJSONArray("notes")
            val notes =
                List(items.length()) { index ->
                    val note = items.getJSONObject(index)
                    PublishedNote(
                        note.getString("id"),
                        note.getLong("created_at_ms"),
                        note.getString("preview"),
                    )
                }
            PublishedNotePage(notes, if (body.isNull("next")) null else body.getString("next"))
        }

    suspend fun remove(id: String, code: String) =
        withContext(Dispatchers.IO) {
            require(sharedNoteId.matches(id))
            request("DELETE", code, suffix = "/$id")
        }

    private fun request(
        method: String,
        code: String,
        suffix: String = "",
        body: ByteArray? = null,
    ): String {
        require(ownerCodePattern.matches(code))
        val connection = URL(SHARING_URL + suffix).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.setRequestProperty("Authorization", "Bearer $code")
            if (body != null) {
                connection.setRequestProperty("Content-Type", "application/json")
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val status = connection.responseCode
            if (
                status == HttpURLConnection.HTTP_UNAUTHORIZED ||
                    status == HttpURLConnection.HTTP_FORBIDDEN
            ) {
                ownerCode = ""
                throw NoteSharingFailure("Check your owner access code and try again.")
            }
            val expected =
                if (method == "GET") HttpURLConnection.HTTP_OK
                else HttpURLConnection.HTTP_NO_CONTENT
            if (status != expected)
                throw NoteSharingFailure(
                    when (status) {
                        400 -> "One of these notes contains data that can’t be shared."
                        413 -> "Share fewer notes at a time."
                        else -> "Note sharing is unavailable. Try again."
                    }
                )
            ownerCode = code
            return if (method == "GET")
                connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            else ""
        } finally {
            connection.disconnect()
        }
    }
}
