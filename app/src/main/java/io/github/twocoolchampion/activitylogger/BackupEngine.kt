package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.IOException
import org.json.JSONException

internal data class RemoteBackupFile(
    val id: String,
    val name: String,
    val size: Long = 0,
    val sha256: String? = null,
    val trashed: Boolean = false,
    val mimeType: String = "",
    val canAddChildren: Boolean = false,
    val parents: List<String> = emptyList(),
    val properties: Map<String, String> = emptyMap(),
)

internal interface BackupRemote {
    fun folder(create: Boolean): String?
    fun backupLocations(): Map<String, String> = folder(create = false)?.let { mapOf(it to "") }.orEmpty()
    val namespace: String get() = ""
    fun list(parent: String, name: String? = null, role: String? = null): List<RemoteBackupFile>
    fun metadata(id: String): RemoteBackupFile
    fun upload(parent: String, name: String, mime: String, file: File, properties: Map<String, String>): RemoteBackupFile
    fun download(id: String, destination: File, maximumBytes: Long)
    fun reserveGenerationDate(name: String, now: Long): Long = now
    fun finishGeneration(name: String) = Unit
}

internal data class BackupGeneration(val id: String, val date: Long, val count: Int, val folderId: String = "", val folderName: String = "")
internal data class BackupCommit(val generationId: String, val timeMillis: Long)

internal class BackupEngine(
    private val remote: BackupRemote,
    private val stagingRoot: File,
    private val audioFile: (String) -> File,
) {
    fun backUp(logs: List<BackupLog>, now: Long = System.currentTimeMillis()): BackupCommit {
        require(logs.size <= BackupArchive.MAX_ENTRIES) { "There are too many entries for one backup." }
        val folder = checkNotNull(remote.folder(create = true))
        return inStagingArea { staged ->
            val availableObjects = remote.list(folder, role = "object").groupBy(RemoteBackupFile::name)
                .mapValues { (_, files) -> files.sortedBy(RemoteBackupFile::id).toMutableList() }
                .toMutableMap()
            fun storeObject(file: File, extension: String, mime: String): BackupObject {
                if (!file.isFile || file.length() == 0L) throw IOException("A saved log's content file is unavailable.")
                val length = file.length()
                val checksum = file.backupSha256()
                val name = "object-$checksum.$extension"
                val candidates = availableObjects.getOrPut(name) { mutableListOf() }
                val objectFile = candidates.firstOrNull { validContent(it, length, checksum) }
                    ?: remote.upload(folder, name, mime, file, mapOf("role" to "object", "sha256" to checksum)).also {
                        check(validContent(it, length, checksum)) { "Drive could not verify an uploaded log file." }
                        candidates.add(it)
                    }
                return BackupObject(objectFile.id, length, checksum)
            }

            val temporary = File(staged, "note-payload")
            val entries = logs.sortedBy(BackupLog::id).map { log ->
                if (log.text == null) {
                    BackupArchiveEntry(log, "voice", storeObject(audioFile(log.id), "m4a", "audio/mp4"))
                } else {
                    verifyBackupHistory(log)
                    NoteFormatting.validate(log.formatJson, log.text)
                    val text = log.text.takeIf { it.isNotEmpty() }?.let {
                        temporary.writeText(it)
                        storeObject(temporary, "txt", "text/plain")
                    }
                    val formatting = log.formatJson.takeIf { it.isNotEmpty() }?.let {
                        temporary.writeText(it)
                        storeObject(temporary, "styles.json", "application/json")
                    }
                    val chunks = writeEditChunks(temporary, log.changes) {
                        storeObject(it, "edits.jsonl", "application/x-ndjson")
                    }
                    BackupArchiveEntry(log, "text", text, formatting, chunks)
                }
            }

            val snapshot = BackupArchive(now, entries).snapshotId()
            val latest = remote.list(folder, role = "manifest")
                .maxWithOrNull(compareBy<RemoteBackupFile>({ it.properties["dateMillis"]?.toLongOrNull() ?: 0 }, { it.id }))
            if (latest != null && latest.properties["snapshot"] == snapshot) {
                val previous = try {
                    readManifest(latest, staged)
                } catch (_: IllegalArgumentException) {
                    null
                } catch (_: JSONException) {
                    null
                } catch (error: DriveResponseException) {
                    if (error.status !in listOf(404, 410)) throw error
                    null
                }
                if (previous?.snapshotId() == snapshot) {
                    remote.finishGeneration(latest.name)
                    return@inStagingArea BackupCommit(latest.id, previous.createdAtMillis)
                }
            }
            val generation = sha256("${latest?.id.orEmpty()}:$snapshot".byteInputStream())
            val generationName = "generation-$generation.json"
            val laterThanPrevious = latest?.properties?.get("dateMillis")?.toLongOrNull()?.let { it + 1 } ?: now
            val date = remote.reserveGenerationDate(generationName, maxOf(now, laterThanPrevious))
            val archive = BackupArchive(date, entries)
            val manifest = File(staged, "manifest.json").apply { writeText(archive.json().toString()) }
            check(manifest.length() <= BackupArchive.MAX_MANIFEST_BYTES) { "The backup manifest is too large." }
            val checksum = manifest.backupSha256()
            val result = remote.upload(folder, generationName, "application/json", manifest, mapOf(
                "role" to "manifest",
                "namespace" to remote.namespace,
                "sha256" to checksum,
                "snapshot" to snapshot,
                "entryCount" to entries.size.toString(),
                "dateMillis" to date.toString(),
            ))
            check(validContent(result, manifest.length(), checksum)) { "Drive could not verify the new manifest." }
            remote.finishGeneration(generationName)
            BackupCommit(result.id, date)
        }
    }

    fun generations(): List<BackupGeneration> {
        return remote.backupLocations().flatMap { (folder, name) ->
            remote.list(folder, role = "manifest")
                .filter { it.properties["namespace"].let { owner -> owner == null || owner == remote.namespace } }
                .mapNotNull { file ->
                    val date = file.properties["dateMillis"]?.toLongOrNull() ?: return@mapNotNull null
                    val count = file.properties["entryCount"]?.toIntOrNull() ?: return@mapNotNull null
                    if (date < 0 || count !in 0..BackupArchive.MAX_ENTRIES) return@mapNotNull null
                    BackupGeneration(file.id, date, count, folder, name)
                }
        }.sortedByDescending(BackupGeneration::date)
    }

    fun restore(generation: BackupGeneration, activate: (List<BackupLog>, File) -> Unit) {
        val folder = generation.folderId.takeIf { it.isNotEmpty() }
            ?: remote.folder(create = false) ?: throw IOException("The Activity Logger backup folder is missing.")
        inStagingArea { staged ->
            val manifest = remote.metadata(generation.id)
            require(!manifest.trashed && folder in manifest.parents && manifest.properties["role"] == "manifest") {
                "This backup generation is outside Activity Logger's backup folder."
            }
            val archive = readManifest(manifest, staged)
            require(archive.entries.size == generation.count && archive.createdAtMillis == generation.date) {
                "The contents of this backup do not match the selected generation."
            }
            val audio = File(staged, "audio")
            check(audio.mkdir()) { "Could not create restore staging storage." }
            val temporary = File(staged, "note-payload")
            val logs = archive.entries.map { entry ->
                if (entry.kind == "voice") {
                    val payload = locatePayload(folder, checkNotNull(entry.payload), "m4a")
                    downloadVerified(payload, File(audio, "${entry.log.id}.m4a"))
                    entry.log
                } else {
                    val text = entry.payload?.let {
                        require(it.size <= MAX_NOTE_UTF8_BYTES) { "A backed-up note exceeds the supported size." }
                        downloadVerified(locatePayload(folder, it, "txt"), temporary)
                        temporary.readUtf8()
                    }.orEmpty()
                    if (archive.version == 1) {
                        require(text.isNotBlank()) { "The backup contains an empty legacy note." }
                        entry.log.copy(text = text)
                    } else {
                        val formatting = entry.formatting?.let {
                            require(it.size <= MAX_NOTE_UTF8_BYTES) { "A note's formatting exceeds the supported size." }
                            downloadVerified(locatePayload(folder, it, "styles.json"), temporary)
                            temporary.readUtf8()
                        }.orEmpty()
                        NoteFormatting.validate(formatting, text)
                        val changes = entry.editChunks.flatMap {
                            require(it.size <= MAX_EDIT_CHUNK_BYTES) { "A backed-up history chunk is too large." }
                            downloadVerified(locatePayload(folder, it, "edits.jsonl"), temporary)
                            readEditChunk(temporary)
                        }
                        entry.log.copy(text = text, formatJson = formatting, changes = changes).also(::verifyBackupHistory)
                    }
                }
            }
            activate(logs, audio)
        }
    }

    private fun locatePayload(folder: String, expected: BackupObject, suffix: String): BackupObject {
        val original = try {
            remote.metadata(expected.id)
        } catch (error: DriveResponseException) {
            if (error.status !in listOf(404, 410)) throw error
            null
        }
        if (original != null && !original.trashed && folder in original.parents &&
            original.properties["role"] == "object" && original.size == expected.size &&
            (original.sha256 == null || original.sha256 == expected.sha256)
        ) return expected

        val replacement = remote.list(folder, name = "object-${expected.sha256}.$suffix", role = "object")
            .firstOrNull { validContent(it, expected.size, expected.sha256) }
        requireNotNull(replacement) {
            "A log file is missing or changed. Choose another backup or recover the file from Drive Trash. Local logs were kept."
        }
        return expected.copy(id = replacement.id)
    }

    private fun readManifest(file: RemoteBackupFile, staging: File): BackupArchive {
        val checksum = file.properties["sha256"]
        require(checksum != null && BackupArchive.digest.matches(checksum) &&
            file.size in 1..BackupArchive.MAX_MANIFEST_BYTES) { "The backup manifest metadata is incomplete." }
        val local = File(staging, "verify-manifest.json")
        downloadVerified(BackupObject(file.id, file.size, checksum), local)
        return BackupArchive.read(local)
    }

    private fun downloadVerified(expected: BackupObject, local: File) {
        remote.download(expected.id, local, expected.size)
        require(local.length() == expected.size && local.backupSha256() == expected.sha256) {
            "A backup file failed its integrity check. Local data was kept."
        }
    }

    private fun validContent(file: RemoteBackupFile, length: Long, checksum: String): Boolean {
        if (file.trashed || file.size != length) return false
        file.sha256?.let { return it == checksum }
        val downloaded = File.createTempFile("verify-upload-", ".tmp", stagingRoot)
        return try {
            remote.download(file.id, downloaded, length)
            downloaded.length() == length && downloaded.backupSha256() == checksum
        } finally {
            downloaded.delete()
        }
    }

    private inline fun <T> inStagingArea(block: (File) -> T): T {
        check(stagingRoot.isDirectory || stagingRoot.mkdirs()) { "Could not create backup staging storage." }
        val directory = java.nio.file.Files.createTempDirectory(stagingRoot.toPath(), "journal-").toFile()
        return try {
            block(directory)
        } finally {
            directory.deleteRecursively()
        }
    }
}
