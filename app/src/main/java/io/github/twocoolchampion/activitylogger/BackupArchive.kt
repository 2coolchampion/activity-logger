package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.time.ZoneId
import org.json.JSONArray
import org.json.JSONObject

internal data class BackupObject(val id: String, val size: Long, val sha256: String)

internal data class BackupArchiveEntry(
    val log: BackupLog,
    val kind: String,
    val payload: BackupObject,
)

internal data class BackupArchive(
    val createdAtMillis: Long,
    val entries: List<BackupArchiveEntry>,
) {
    fun json(): JSONObject = JSONObject()
        .put("format_version", VERSION)
        .put("created_at_ms", createdAtMillis)
        .put("entries", JSONArray().apply {
            entries.forEach { entry ->
                val log = entry.log
                put(JSONObject()
                    .put("id", log.id)
                    .put("kind", entry.kind)
                    .put("created_at_ms", log.startedAtMillis)
                    .put("updated_at_ms", log.updatedAtMillis)
                    .put("zone_id_at_capture", log.zoneId)
                    .put("duration_ms", log.durationMillis ?: JSONObject.NULL)
                    .put("interrupted", log.interrupted)
                    .put("payload", JSONObject()
                        .put("drive_id", entry.payload.id)
                        .put("byte_count", entry.payload.size)
                        .put("sha256", entry.payload.sha256)),
                )
            }
        })

    fun snapshotId(): String = sha256(json().getJSONArray("entries").toString().byteInputStream())

    companion object {
        const val VERSION = 1
        const val MAX_MANIFEST_BYTES = 64L * 1024 * 1024
        const val MAX_ENTRIES = 100_000
        private val localId = Regex("[a-zA-Z0-9_-]{1,128}")
        val remoteId = Regex("[a-zA-Z0-9_-]{1,256}")
        val digest = Regex("[a-f0-9]{64}")

        fun read(file: File): BackupArchive {
            require(file.length() in 1..MAX_MANIFEST_BYTES) { "The backup manifest size is invalid." }
            val root = JSONObject(file.readText(Charsets.UTF_8))
            require(root.getInt("format_version") == VERSION) { "This backup uses an unsupported format version." }
            val entries = root.getJSONArray("entries")
            val date = root.getLong("created_at_ms")
            require(date >= 0 && entries.length() <= MAX_ENTRIES) { "The backup manifest is invalid." }
            val seen = mutableSetOf<String>()
            val logs = List(entries.length()) { index ->
                val item = entries.getJSONObject(index)
                val id = item.getString("id")
                require(localId.matches(id) && seen.add(id)) { "The backup contains an invalid or duplicate log ID." }
                val kind = item.getString("kind")
                val duration = if (item.isNull("duration_ms")) null else item.getLong("duration_ms")
                val interrupted = item.getBoolean("interrupted")
                require((kind == "voice" && duration != null && duration > 0) ||
                    (kind == "text" && duration == null && !interrupted)) { "The backup contains an invalid log." }
                val startingTime = item.getLong("created_at_ms")
                val updateTime = item.getLong("updated_at_ms")
                val zone = item.getString("zone_id_at_capture")
                ZoneId.of(zone)
                require(startingTime >= 0 && updateTime >= 0) { "The backup contains an invalid log date." }

                val objectData = item.getJSONObject("payload")
                val objectId = objectData.getString("drive_id")
                val size = objectData.getLong("byte_count")
                val checksum = objectData.getString("sha256")
                require(remoteId.matches(objectId) && size > 0 && digest.matches(checksum)) {
                    "The backup contains an invalid file reference."
                }

                BackupArchiveEntry(
                    BackupLog(id, startingTime, zone, duration, interrupted, null, updateTime),
                    kind,
                    BackupObject(objectId, size, checksum),
                )
            }
            return BackupArchive(date, logs)
        }
    }
}

internal fun sha256(input: InputStream): String = input.use { stream ->
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    while (true) {
        val size = stream.read(buffer)
        if (size < 0) break
        digest.update(buffer, 0, size)
    }
    digest.digest().joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
}

internal fun File.backupSha256(): String = sha256(inputStream())

internal fun File.readBackupText(): String {
    if (length() > BackupArchive.MAX_MANIFEST_BYTES) throw IOException("A backed-up note exceeds the supported file size.")
    val text = Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(readBytes())).toString()
    require(text.isNotBlank()) { "The backup contains an empty note." }
    return text
}
