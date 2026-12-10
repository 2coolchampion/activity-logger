package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.time.ZoneId
import org.json.JSONArray
import org.json.JSONObject

internal data class BackupObject(val id: String, val size: Long, val sha256: String) {
    fun json(): JSONObject =
        JSONObject().put("drive_id", id).put("byte_count", size).put("sha256", sha256)

    companion object {
        fun read(json: JSONObject): BackupObject {
            val result =
                BackupObject(
                    json.getString("drive_id"),
                    json.getLong("byte_count"),
                    json.getString("sha256"),
                )
            require(
                BackupArchive.remoteId.matches(result.id) &&
                    result.size > 0 &&
                    BackupArchive.digest.matches(result.sha256)
            ) {
                "The backup contains an invalid file reference."
            }
            return result
        }
    }
}

internal data class BackupArchiveEntry(
    val log: BackupLog,
    val kind: String,
    val payload: BackupObject?,
    val formatting: BackupObject? = null,
    val editChunks: List<BackupObject> = emptyList(),
)

internal data class BackupArchive(
    val createdAtMillis: Long,
    val entries: List<BackupArchiveEntry>,
    val version: Int = 2,
) {
    fun json(): JSONObject =
        JSONObject()
            .put("format_version", version)
            .put("created_at_ms", createdAtMillis)
            .put(
                "entries",
                JSONArray().apply {
                    entries.forEach { entry ->
                        val log = entry.log
                        val item =
                            JSONObject()
                                .put("id", log.id)
                                .put("kind", entry.kind)
                                .put("created_at_ms", log.startedAtMillis)
                                .put("updated_at_ms", log.updatedAtMillis)
                                .put("zone_id_at_capture", log.zoneId)
                                .put("duration_ms", log.durationMillis ?: JSONObject.NULL)
                                .put("interrupted", log.interrupted)
                                .put("payload", entry.payload?.json() ?: JSONObject.NULL)
                        if (version >= 2 && entry.kind == "text") {
                            item
                                .put("draft", log.draft)
                                .put("formatting", entry.formatting?.json() ?: JSONObject.NULL)
                                .put(
                                    "edit_chunks",
                                    JSONArray().apply {
                                        entry.editChunks.forEach { put(it.json()) }
                                    },
                                )
                        }
                        put(item)
                    }
                },
            )

    fun snapshotId(): String = sha256(json().getJSONArray("entries").toString().byteInputStream())

    companion object {
        const val MAX_MANIFEST_BYTES = 64L * 1024 * 1024
        const val MAX_ENTRIES = 100_000
        private val localId = Regex("[a-zA-Z0-9_-]{1,128}")
        val remoteId = Regex("[a-zA-Z0-9_-]{1,256}")
        val digest = Regex("[a-f0-9]{64}")

        fun read(file: File): BackupArchive {
            require(file.length() in 1..MAX_MANIFEST_BYTES) {
                "The backup manifest size is invalid."
            }
            val root = JSONObject(file.readUtf8())
            val version = root.getInt("format_version")
            require(version in 1..2) { "This backup uses an unsupported format version." }
            val entries = root.getJSONArray("entries")
            val date = root.getLong("created_at_ms")
            require(date >= 0 && entries.length() <= MAX_ENTRIES) {
                "The backup manifest is invalid."
            }
            val seen = mutableSetOf<String>()
            val logs =
                List(entries.length()) { index ->
                    val item = entries.getJSONObject(index)
                    val id = item.getString("id")
                    require(localId.matches(id) && seen.add(id)) {
                        "The backup contains an invalid or duplicate log ID."
                    }
                    val kind = item.getString("kind")
                    val duration =
                        if (item.isNull("duration_ms")) null else item.getLong("duration_ms")
                    val interrupted = item.getBoolean("interrupted")
                    require(
                        (kind == "voice" && duration != null && duration > 0) ||
                            (kind == "text" && duration == null && !interrupted)
                    ) {
                        "The backup contains an invalid log."
                    }
                    val startingTime = item.getLong("created_at_ms")
                    val updateTime = item.getLong("updated_at_ms")
                    val zone = item.getString("zone_id_at_capture")
                    ZoneId.of(zone)
                    require(startingTime >= 0 && updateTime >= 0) {
                        "The backup contains an invalid log date."
                    }

                    val hasHistory = version == 2 && kind == "text"
                    val payload =
                        if (hasHistory && item.get("payload") == JSONObject.NULL) null
                        else BackupObject.read(item.getJSONObject("payload"))
                    val formatting =
                        if (hasHistory && item.get("formatting") != JSONObject.NULL)
                            BackupObject.read(item.getJSONObject("formatting"))
                        else null
                    val chunks =
                        if (hasHistory) {
                            val refs = item.getJSONArray("edit_chunks")
                            require(refs.length() > 0) { "A note has no edit history." }
                            List(refs.length()) { BackupObject.read(refs.getJSONObject(it)) }
                        } else emptyList()

                    BackupArchiveEntry(
                        BackupLog(
                            id,
                            startingTime,
                            zone,
                            duration,
                            interrupted,
                            null,
                            updateTime,
                            draft = hasHistory && item.getBoolean("draft"),
                        ),
                        kind,
                        payload,
                        formatting,
                        chunks,
                    )
                }
            return BackupArchive(date, logs, version)
        }
    }
}

internal fun sha256(input: InputStream): String =
    input.use { stream ->
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val size = stream.read(buffer)
            if (size < 0) break
            digest.update(buffer, 0, size)
        }
        digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

internal fun File.backupSha256(): String = sha256(inputStream())

internal fun File.readUtf8(): String =
    Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(readBytes())).toString()
