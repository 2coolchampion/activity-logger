package io.github.twocoolchampion.activitylogger

import android.content.Context
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.json.JSONArray
import org.json.JSONObject

internal class DriveResponseException(val status: Int, val rateLimited: Boolean = false) :
    IOException("Google Drive returned HTTP $status.")

internal data class DriveAccount(val id: String, val name: String, val email: String?)

internal class DriveTransport(
    context: Context,
    private val accessToken: String,
    private val active: () -> Boolean,
    private val destinationId: String? = null,
) : BackupRemote {
    private val uploadState =
        context.getSharedPreferences("drive-upload-sessions", Context.MODE_PRIVATE)
    override val namespace = context.packageName
    private val appName = context.applicationInfo.loadLabel(context.packageManager).toString()
    private var accountId: String? = null

    fun account(): DriveAccount {
        val user =
            json("$API/about?fields=user(permissionId,displayName,emailAddress)")
                .getJSONObject("user")
        val id = user.getString("permissionId")
        check(id.isNotEmpty()) { "Google Drive could not identify the linked account." }
        accountId = id
        return DriveAccount(
            id,
            user.optString("displayName", "Google account"),
            user.optString("emailAddress").ifBlank { null },
        )
    }

    override fun folder(create: Boolean): String? {
        destinationId?.let {
            return destination(it).id
        }
        ownFolders()
            .firstOrNull { it.properties["destination"] != "custom" }
            ?.let {
                return it.id
            }
        if (!create) return null
        return createFolder("$appName Backups", custom = false).id
    }

    fun destination(id: String): RemoteBackupFile {
        require(BackupArchive.remoteId.matches(id)) {
            "Enter a Google Drive folder link or folder ID."
        }
        val result =
            try {
                metadata(id)
            } catch (error: DriveResponseException) {
                if (error.status !in listOf(403, 404)) throw error
                throw IllegalArgumentException(
                    "This folder is unavailable with Activity Logger’s Drive access. Choose an accessible folder or create one here."
                )
            }
        require(!result.trashed && result.mimeType == FOLDER && result.canAddChildren) {
            "Choose a folder this app can write to."
        }
        return result
    }

    fun writableFolders(): List<RemoteBackupFile> =
        listFiles("mimeType = '$FOLDER'")
            .filter { it.canAddChildren }
            .sortedBy { it.name.lowercase() }

    override fun backupLocations(): Map<String, String> {
        val known = ownFolders().associate { it.id to it.name }.toMutableMap()
        val manifestParents =
            listFiles(
                    "appProperties has { key='role' and value='manifest' } and " +
                        "appProperties has { key='namespace' and value='${escape(namespace)}' }"
                )
                .flatMap { it.parents }
        for (id in (manifestParents + listOfNotNull(destinationId)).distinct()) {
            if (id in known) continue
            val info =
                try {
                    metadata(id)
                } catch (error: DriveResponseException) {
                    if (error.status !in listOf(403, 404, 410)) throw error
                    null
                }
            if (info != null && !info.trashed && info.mimeType == FOLDER) known[id] = info.name
        }
        return known
    }

    private fun ownFolders() =
        listFiles(
                "mimeType = '$FOLDER' and appProperties has { key='namespace' and value='${escape(namespace)}' }"
            )
            .sortedBy(RemoteBackupFile::id)

    fun createFolder(name: String, custom: Boolean = true): RemoteBackupFile {
        require(name.isNotBlank() && name.length <= 120) {
            "Enter a folder name up to 120 characters."
        }
        val key = uploadKey(if (custom) "folder:$name" else "folder")
        val properties = JSONObject().put("namespace", namespace)
        if (custom) properties.put("destination", "custom")
        val data =
            JSONObject()
                .put("id", plannedId(key))
                .put("name", name)
                .put("mimeType", FOLDER)
                .put("appProperties", properties)
        val id = data.getString("id")
        try {
            val folder = json("$API/files?fields=$FILE_FIELDS", "POST", data).remoteFile()
            clearUpload(key)
            return folder
        } catch (error: DriveResponseException) {
            if (error.status != 409) throw error
            val found = metadata(id)
            check(!found.trashed && found.properties["namespace"] == namespace) {
                "The saved backup folder belongs to a different application."
            }
            clearUpload(key)
            return found
        }
    }

    override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> {
        val filters = mutableListOf("'${escape(parent)}' in parents")
        name?.let { filters.add("name = '${escape(it)}'") }
        role?.let { filters.add("appProperties has { key='role' and value='${escape(it)}' }") }
        return listFiles(filters.joinToString(" and "))
    }

    override fun metadata(id: String): RemoteBackupFile =
        json("$API/files/${id.url()}?fields=$FILE_FIELDS").remoteFile()

    override fun upload(
        parent: String,
        name: String,
        mime: String,
        file: File,
        properties: Map<String, String>,
    ): RemoteBackupFile {
        val key = uploadKey("$parent/$name")
        val id = plannedId(key)
        val existing =
            try {
                metadata(id)
            } catch (error: DriveResponseException) {
                if (error.status != 404) throw error
                null
            }
        if (existing != null) {
            if (existing.trashed) {
                clearUpload(key)
                return upload(parent, name, mime, file, properties)
            }
            check(
                existing.name == name &&
                    parent in existing.parents &&
                    existing.properties == properties &&
                    existing.size == file.length()
            ) {
                "Drive's stored upload conflicts with this file."
            }
            clearUpload(key)
            return existing
        }

        val session = uploadState.getString("$key:session", null)
        val status = session?.let { queryOffset(it, file.length()) }
        status?.completed?.let {
            val stored = metadata(it.id)
            clearUpload(key)
            return stored
        }
        val uri: String
        var offset: Long
        if (session != null && status != null) {
            uri = session
            offset = status.offset
        } else {
            try {
                uri = startUpload(id, parent, name, mime, file.length(), properties)
            } catch (error: DriveResponseException) {
                if (error.status != 409) throw error
                val uploaded = metadata(id)
                check(
                    uploaded.name == name &&
                        parent in uploaded.parents &&
                        uploaded.properties == properties
                ) {
                    "Drive's stored upload conflicts with this file."
                }
                clearUpload(key)
                return uploaded
            }
            check(uploadState.edit().putString("$key:session", uri).commit()) {
                "Could not save retry state."
            }
            offset = 0
        }

        RandomAccessFile(file, "r").use { source ->
            while (offset < source.length()) {
                val length = minOf(source.length() - offset, CHUNK)
                val progress =
                    request(uri, "PUT") { connection ->
                        connection.setRequestProperty("Content-Type", mime)
                        connection.setRequestProperty(
                            "Content-Range",
                            "bytes $offset-${offset + length - 1}/${source.length()}",
                        )
                        connection.doOutput = true
                        connection.setFixedLengthStreamingMode(length)
                        source.seek(offset)
                        connection.outputStream.use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var remaining = length
                            while (remaining > 0) {
                                if (!active()) throw DriveReconnectException()
                                val read =
                                    source.read(
                                        buffer,
                                        0,
                                        minOf(buffer.size.toLong(), remaining).toInt(),
                                    )
                                if (read < 0)
                                    throw IOException(
                                        "The local file changed while it was being backed up."
                                    )
                                output.write(buffer, 0, read)
                                remaining -= read
                            }
                        }
                        connection.progress()
                    }
                progress.completed?.let {
                    val stored = metadata(it.id)
                    clearUpload(key)
                    return stored
                }
                if (progress.offset <= offset || progress.offset > offset + length) {
                    throw IOException("Drive could not advance the upload.")
                }
                offset = progress.offset
            }
        }
        throw IOException("Drive did not confirm the completed upload.")
    }

    override fun reserveGenerationDate(name: String, now: Long): Long {
        val key = uploadKey(name) + ":date"
        if (uploadState.contains(key)) return uploadState.getLong(key, now)
        check(uploadState.edit().putLong(key, now).commit()) {
            "Could not save backup retry state."
        }
        return now
    }

    override fun finishGeneration(name: String) {
        uploadState.edit().remove(uploadKey(name) + ":date").apply()
    }

    override fun download(id: String, destination: File, maximumBytes: Long) {
        request("$API/files/${id.url()}?alt=media", "GET") { connection ->
            connection.requireSuccess()
            destination.outputStream().use { output ->
                connection.inputStream.use { input ->
                    val buffer = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > maximumBytes)
                            throw IOException("A backup file exceeds the expected size.")
                        output.write(buffer, 0, count)
                    }
                }
            }
        }
    }

    private fun listFiles(query: String): List<RemoteBackupFile> = buildList {
        var token = ""
        do {
            val next = if (token.isEmpty()) "" else "&pageToken=${token.url()}"
            val files =
                json(
                    "$API/files?fields=nextPageToken,files($FILE_FIELDS)&pageSize=1000&spaces=drive" +
                        "&q=${("trashed = false and " + query).url()}$next"
                )
            val batch = files.getJSONArray("files")
            repeat(batch.length()) { index -> add(batch.getJSONObject(index).remoteFile()) }
            token = files.optString("nextPageToken")
        } while (token.isNotEmpty())
    }

    private fun plannedId(key: String): String {
        uploadState.getString("$key:id", null)?.let {
            return it
        }
        val id =
            json("$API/files/generateIds?count=1&space=drive&type=files")
                .getJSONArray("ids")
                .getString(0)
        check(BackupArchive.remoteId.matches(id)) { "Drive returned an invalid upload identifier." }
        check(uploadState.edit().putString("$key:id", id).commit()) {
            "Could not save retry state."
        }
        return id
    }

    private fun uploadKey(name: String): String =
        sha256("${checkNotNull(accountId)}:$name".byteInputStream())

    private fun clearUpload(key: String) {
        uploadState.edit().remove("$key:id").remove("$key:session").apply()
    }

    private fun startUpload(
        id: String,
        parent: String,
        name: String,
        mime: String,
        length: Long,
        properties: Map<String, String>,
    ): String {
        val data =
            JSONObject()
                .put("id", id)
                .put("name", name)
                .put("parents", JSONArray().put(parent))
                .put("appProperties", JSONObject(properties))
                .toString()
                .toByteArray()
        return request("$UPLOAD/files?uploadType=resumable&fields=$FILE_FIELDS", "POST") {
            connection ->
            connection.setRequestProperty("X-Upload-Content-Type", mime)
            connection.setRequestProperty("X-Upload-Content-Length", length.toString())
            connection.writeJson(data)
            connection.requireSuccess()
            checkNotNull(connection.getHeaderField("Location")) {
                "Drive did not provide an upload session."
            }
        }
    }

    private fun queryOffset(uri: String, size: Long): UploadProgress? =
        request(uri, "PUT") { connection ->
            connection.setRequestProperty("Content-Range", "bytes */$size")
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(0)
            connection.outputStream.close()
            if (connection.responseCode in listOf(404, 410)) null else connection.progress()
        }

    private data class UploadProgress(
        val offset: Long = 0,
        val completed: RemoteBackupFile? = null,
    )

    private fun HttpURLConnection.progress(): UploadProgress {
        if (responseCode == 308) {
            val end = getHeaderField("Range")?.substringAfterLast('-')?.toLongOrNull()
            return UploadProgress(if (end == null) 0 else end + 1)
        }
        requireSuccess()
        return UploadProgress(completed = responseJson().remoteFile())
    }

    private fun json(url: String, method: String = "GET", body: JSONObject? = null): JSONObject =
        request(url, method) { connection ->
            body?.let { connection.writeJson(it.toString().toByteArray()) }
            connection.requireSuccess()
            connection.responseJson()
        }

    private inline fun <T> request(
        destination: String,
        method: String,
        action: (HttpURLConnection) -> T,
    ): T {
        if (!active()) throw DriveReconnectException()
        val url = URL(destination)
        check(
            url.protocol == "https" &&
                url.host == "www.googleapis.com" &&
                url.userInfo == null &&
                (url.port == -1 || url.port == 443)
        ) {
            "Drive returned an invalid upload address."
        }
        val connection = url.openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = method
            connection.connectTimeout = 20_000
            connection.readTimeout = 45_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Authorization", "Bearer $accessToken")
            action(connection)
        } finally {
            connection.disconnect()
        }
    }

    private fun HttpURLConnection.writeJson(data: ByteArray) {
        setRequestProperty("Content-Type", "application/json; charset=UTF-8")
        doOutput = true
        setFixedLengthStreamingMode(data.size)
        outputStream.use { it.write(data) }
    }

    private fun HttpURLConnection.requireSuccess() {
        val status = responseCode
        if (status in 200..299) return
        val throttled =
            status == 403 &&
                errorStream?.bufferedReader()?.use { reader ->
                    val buffer = CharArray(4_096)
                    val count = reader.read(buffer)
                    val reason = if (count > 0) String(buffer, 0, count) else ""
                    "rateLimitExceeded" in reason || "userRateLimitExceeded" in reason
                } == true
        throw DriveResponseException(status, throttled)
    }

    private fun HttpURLConnection.responseJson(): JSONObject =
        inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }

    private fun JSONObject.remoteFile(): RemoteBackupFile {
        val rawProperties = optJSONObject("appProperties") ?: JSONObject()
        val rawParents = optJSONArray("parents") ?: JSONArray()
        return RemoteBackupFile(
            id = getString("id"),
            name = optString("name"),
            size = optLong("size"),
            sha256 = optString("sha256Checksum").ifBlank { null },
            trashed = optBoolean("trashed"),
            mimeType = optString("mimeType"),
            canAddChildren = optJSONObject("capabilities")?.optBoolean("canAddChildren") == true,
            parents = List(rawParents.length()) { rawParents.getString(it) },
            properties = rawProperties.keys().asSequence().associateWith(rawProperties::getString),
        )
    }

    private fun escape(text: String) = text.replace("\\", "\\\\").replace("'", "\\'")

    private fun String.url() = URLEncoder.encode(this, "UTF-8").replace("+", "%20")

    private companion object {
        const val API = "https://www.googleapis.com/drive/v3"
        const val UPLOAD = "https://www.googleapis.com/upload/drive/v3"
        const val FOLDER = "application/vnd.google-apps.folder"
        const val FILE_FIELDS =
            "id,name,size,sha256Checksum,trashed,parents,appProperties,mimeType,capabilities(canAddChildren)"
        const val CHUNK = 4L * 1024 * 1024
    }
}
