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

    fun backupLocations(): Map<String, String> =
        folder(create = false)?.let { mapOf(it to "") }.orEmpty()

    val namespace: String
        get() = ""

    fun list(parent: String, name: String? = null, role: String? = null): List<RemoteBackupFile>

    fun metadata(id: String): RemoteBackupFile

    fun upload(
        parent: String,
        name: String,
        mime: String,
        file: File,
        properties: Map<String, String>,
    ): RemoteBackupFile

    fun download(id: String, destination: File, maximumBytes: Long)

    fun reserveGenerationDate(name: String, now: Long): Long = now

    fun finishGeneration(name: String) = Unit
}

internal data class BackupGeneration(
    val id: String,
    val date: Long,
    val count: Int,
    val folderId: String = "",
    val folderName: String = "",
)

internal data class BackupCommit(val generationId: String, val timeMillis: Long)

internal class BackupEngine(
    private val remote: BackupRemote,
    private val stagingRoot: File,
    private val audioFile: (String) -> File,
    private val verifyRecording: (File) -> Unit = ::verifyRestoredRecording,
) {
    fun backUp(logs: List<BackupLog>, now: Long = System.currentTimeMillis()): BackupCommit {
        require(logs.size <= BackupArchive.MAX_ENTRIES) {
            "There are too many entries for one backup."
        }
        val folder = checkNotNull(remote.folder(create = true))
        return inStagingArea { staged ->
            val availableObjects =
                remote
                    .list(folder, role = "object")
                    .groupBy(RemoteBackupFile::name)
                    .mapValues { (_, files) ->
                        files.sortedBy(RemoteBackupFile::id).toMutableList()
                    }
                    .toMutableMap()
            fun storeObject(file: File, extension: String, mime: String): BackupObject {
                if (!file.isFile || file.length() == 0L)
                    throw IOException("A saved log's content file is unavailable.")
                val length = file.length()
                val checksum = file.backupSha256()
                val name = "object-$checksum.$extension"
                val candidates = availableObjects.getOrPut(name) { mutableListOf() }
                val objectFile =
                    candidates.firstOrNull { validContent(it, length, checksum) }
                        ?: remote
                            .upload(
                                folder,
                                name,
                                mime,
                                file,
                                mapOf("role" to "object", "sha256" to checksum),
                            )
                            .also {
                                check(validContent(it, length, checksum)) {
                                    "Drive could not verify an uploaded log file."
                                }
                                candidates.add(it)
                            }
                return BackupObject(objectFile.id, length, checksum)
            }

            val temporary = File(staged, "note-payload")
            val entries =
                logs.sortedBy(BackupLog::id).map { log ->
                    if (log.text == null) {
                        BackupArchiveEntry(
                            log,
                            "voice",
                            storeObject(audioFile(log.id), "m4a", "audio/mp4"),
                        )
                    } else {
                        verifyBackupHistory(log)
                        NoteFormatting.validate(log.formatJson, log.text)
                        val text =
                            log.text
                                .takeIf { it.isNotEmpty() }
                                ?.let {
                                    temporary.writeText(it)
                                    storeObject(temporary, "txt", "text/plain")
                                }
                        val formatting =
                            log.formatJson
                                .takeIf { it.isNotEmpty() }
                                ?.let {
                                    temporary.writeText(it)
                                    storeObject(temporary, "styles.json", "application/json")
                                }
                        val chunks =
                            writeEditChunks(temporary, log.changes) {
                                storeObject(it, "edits.jsonl", "application/x-ndjson")
                            }
                        BackupArchiveEntry(log, "text", text, formatting, chunks)
                    }
                }

            val snapshot = BackupArchive(now, entries).snapshotId()
            val latest =
                remote
                    .list(folder, role = "manifest")
                    .maxWithOrNull(
                        compareBy<RemoteBackupFile>(
                            { it.properties["dateMillis"]?.toLongOrNull() ?: 0 },
                            { it.id },
                        )
                    )
            if (latest != null && latest.properties["snapshot"] == snapshot) {
                val previous =
                    try {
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
            val laterThanPrevious =
                latest?.properties?.get("dateMillis")?.toLongOrNull()?.let { it + 1 } ?: now
            val date = remote.reserveGenerationDate(generationName, maxOf(now, laterThanPrevious))
            val archive = BackupArchive(date, entries)
            val manifest =
                File(staged, "manifest.json").apply { writeText(archive.json().toString()) }
            check(manifest.length() <= BackupArchive.MAX_MANIFEST_BYTES) {
                "The backup manifest is too large."
            }
            val checksum = manifest.backupSha256()
            val result =
                remote.upload(
                    folder,
                    generationName,
                    "application/json",
                    manifest,
                    mapOf(
                        "role" to "manifest",
                        "namespace" to remote.namespace,
                        "sha256" to checksum,
                        "snapshot" to snapshot,
                        "entryCount" to entries.size.toString(),
                        "dateMillis" to date.toString(),
                    ),
                )
            check(validContent(result, manifest.length(), checksum)) {
                "Drive could not verify the new manifest."
            }
            remote.finishGeneration(generationName)
            BackupCommit(result.id, date)
        }
    }

    fun generations(): List<BackupGeneration> {
        return remote
            .backupLocations()
            .flatMap { (folder, name) ->
                remote.list(folder, role = "manifest").filter(::belongsToThisApp).mapNotNull { file
                    ->
                    val date =
                        file.properties["dateMillis"]?.toLongOrNull() ?: return@mapNotNull null
                    val count =
                        file.properties["entryCount"]?.toIntOrNull() ?: return@mapNotNull null
                    if (date < 0 || count !in 0..BackupArchive.MAX_ENTRIES) return@mapNotNull null
                    BackupGeneration(file.id, date, count, folder, name)
                }
            }
            .sortedByDescending(BackupGeneration::date)
    }

    fun restore(generation: BackupGeneration, stage: File): StagedJournal {
        val folder =
            generation.folderId.takeIf { it.isNotEmpty() }
                ?: remote.folder(create = false)
                ?: throw IOException("The Activity Logger backup folder is missing.")
        val manifest = remote.metadata(generation.id)
        require(
            !manifest.trashed &&
                folder in manifest.parents &&
                manifest.properties["role"] == "manifest" &&
                belongsToThisApp(manifest)
        ) {
            "This backup generation is outside Activity Logger's backup folder."
        }
        val archive = readManifest(manifest, stage)
        require(
            archive.entries.size == generation.count && archive.createdAtMillis == generation.date
        ) {
            "The contents of this backup do not match the selected generation."
        }

        val audio = File(stage, "recordings")
        val notes = File(stage, "notes")
        check(audio.isDirectory || audio.mkdir()) {
            "Could not create restore storage for recordings."
        }
        check(notes.mkdir()) { "Could not create restore storage for notes." }
        val chunkFile = File(stage, "edit-chunk")
        val logs =
            archive.entries.map { entry ->
                if (entry.kind == "voice") {
                    val recording = File(audio, "${entry.log.id}.m4a")
                    downloadRestorePayload(folder, checkNotNull(entry.payload), "m4a", recording)
                    verifyRecording(recording)
                    StagedLog(entry.log)
                } else {
                    StagedLog(
                        entry.log,
                        restoreNote(entry, archive.version, folder, notes, chunkFile),
                    )
                }
            }
        return StagedJournal(logs)
    }

    private fun restoreNote(
        entry: BackupArchiveEntry,
        version: Int,
        folder: String,
        notes: File,
        chunkFile: File,
    ): StagedNote {
        val id = entry.log.id
        val contentFile =
            entry.payload?.let {
                require(it.size <= MAX_NOTE_UTF8_BYTES) {
                    "A backed-up note exceeds the supported size."
                }
                File(notes, "$id.txt").also { file ->
                    downloadRestorePayload(folder, it, "txt", file)
                }
            }
        val text = contentFile?.readUtf8().orEmpty()
        val historyFile = File(notes, "$id.edits.jsonl")
        if (version == 1) {
            require(text.isNotBlank()) { "The backup contains an empty legacy note." }
            historyFile.writeText(
                NoteChange.baseline(text, entry.log.updatedAtMillis).backupJson().toString() + "\n"
            )
            return StagedNote(contentFile, null, historyFile, legacyUpdatedAt = true)
        }

        val formattingFile =
            entry.formatting?.let {
                require(it.size <= MAX_NOTE_UTF8_BYTES) {
                    "A note's formatting exceeds the supported size."
                }
                File(notes, "$id.styles.json").also { file ->
                    downloadRestorePayload(folder, it, "styles.json", file)
                }
            }
        NoteFormatting.validate(formattingFile?.readUtf8().orEmpty(), text)

        val verifier = BackupHistoryVerifier()
        historyFile.bufferedWriter().use { output ->
            entry.editChunks.forEach { reference ->
                require(reference.size <= MAX_EDIT_CHUNK_BYTES) {
                    "A backed-up history chunk is too large."
                }
                downloadRestorePayload(folder, reference, "edits.jsonl", chunkFile)
                visitEditChunk(chunkFile) { line, change ->
                    verifier.append(change)
                    output.appendLine(line)
                }
            }
        }
        return StagedNote(
            contentFile,
            formattingFile,
            historyFile,
            verifier.finish(text, entry.log.updatedAtMillis),
        )
    }

    private fun belongsToThisApp(file: RemoteBackupFile): Boolean =
        file.properties["namespace"].let { owner -> owner == null || owner == remote.namespace }

    private fun downloadRestorePayload(
        folder: String,
        expected: BackupObject,
        suffix: String,
        local: File,
    ) {
        fun downloadCandidate(candidate: RemoteBackupFile): Boolean {
            if (
                candidate.trashed ||
                    folder !in candidate.parents ||
                    candidate.properties["role"] != "object" ||
                    candidate.size != expected.size ||
                    (candidate.sha256 != null && candidate.sha256 != expected.sha256)
            )
                return false

            // Verify the bytes in the restore destination so a successful candidate is downloaded
            // only once.
            return ignoreMissingObject {
                remote.download(candidate.id, local, expected.size)
                local.matchesBackupObject(expected)
            } == true
        }

        val original = ignoreMissingObject { remote.metadata(expected.id) }
        if (original != null && downloadCandidate(original)) return

        val replacementName = "object-${expected.sha256}.$suffix"
        val recovered =
            remote.list(folder, name = replacementName, role = "object").any {
                it.id != expected.id && downloadCandidate(it)
            }
        require(recovered) {
            "A log file is missing or changed. Choose another backup or recover the file from Drive Trash. Local logs were kept."
        }
    }

    private inline fun <T> ignoreMissingObject(action: () -> T): T? =
        try {
            action()
        } catch (error: DriveResponseException) {
            if (error.status != 404 && error.status != 410) throw error
            null
        }

    private fun readManifest(file: RemoteBackupFile, staging: File): BackupArchive {
        val checksum = file.properties["sha256"]
        require(
            checksum != null &&
                BackupArchive.digest.matches(checksum) &&
                file.size in 1..BackupArchive.MAX_MANIFEST_BYTES
        ) {
            "The backup manifest metadata is incomplete."
        }
        val local = File(staging, "verify-manifest.json")
        downloadVerified(BackupObject(file.id, file.size, checksum), local)
        return BackupArchive.read(local)
    }

    private fun downloadVerified(expected: BackupObject, local: File) {
        remote.download(expected.id, local, expected.size)
        require(local.matchesBackupObject(expected)) {
            "A backup file failed its integrity check. Local data was kept."
        }
    }

    private fun File.matchesBackupObject(expected: BackupObject): Boolean =
        length() == expected.size && backupSha256() == expected.sha256

    private fun validContent(file: RemoteBackupFile, length: Long, checksum: String): Boolean {
        if (file.trashed || file.size != length) return false
        file.sha256?.let {
            return it == checksum
        }
        val downloaded = File.createTempFile("verify-upload-", ".tmp", stagingRoot)
        return try {
            remote.download(file.id, downloaded, length)
            downloaded.length() == length && downloaded.backupSha256() == checksum
        } finally {
            downloaded.delete()
        }
    }

    private inline fun <T> inStagingArea(block: (File) -> T): T {
        check(stagingRoot.isDirectory || stagingRoot.mkdirs()) {
            "Could not create backup staging storage."
        }
        val directory =
            java.nio.file.Files.createTempDirectory(stagingRoot.toPath(), "journal-").toFile()
        return try {
            block(directory)
        } finally {
            directory.deleteRecursively()
        }
    }
}

internal fun VoiceHistory.restoreGeneration(
    generation: BackupGeneration,
    activateWith: (() -> Unit) -> Unit,
    engine: () -> BackupEngine,
) = restoreFrom(activateWith = activateWith) { stage -> engine().restore(generation, stage) }
