package io.github.twocoolchampion.activitylogger

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID
import org.json.JSONObject

private data class FixtureDriveObject(val metadata: RemoteBackupFile, val bytes: ByteArray) {
    fun reference() = BackupObject(metadata.id, metadata.size, checkNotNull(metadata.sha256))
}

/** Synthetic Drive generations with optional app-private upload storage for the replacement fixture. */
internal class MigrationFixtureDrive(
    audio: ByteArray,
    includeRecoveryGeneration: Boolean = false,
    private val replacementUploads: File? = null,
    private val beforeDownload: () -> Unit,
) : BackupRemote {
    private val locations = linkedMapOf(
        "fixture-v2" to "Fixture v2",
        "fixture-v1" to "Fixture v1",
        "fixture-missing" to "Fixture missing object",
        "fixture-corrupt" to "Fixture corrupt object",
    ).apply {
        if (includeRecoveryGeneration || replacementUploads != null) put(RECOVERY_FOLDER, "Fixture recovery v2")
    }
    private val objects = locations.keys.flatMapIndexed { index, folder ->
        val recovery = folder == RECOVERY_FOLDER
        val current = folder == "fixture-v2" || recovery
        val missing = folder == "fixture-missing"
        val corrupt = folder == "fixture-corrupt"
        val seededNote = if (current) MigrationFixture.formatted else MigrationFixture.legacy
        val note = if (recovery && replacementUploads != null) {
            seededNote.copy(log = seededNote.log.copy(id = "fixture-river"))
        } else seededNote
        val payload = file(folder, "text", note.log.text.toByteArray(), "object")
        val formatting = if (current) file(folder, "styles", note.log.formatJson.toByteArray(), "object") else null
        val edits = if (current) editFile(folder, "edits", note.changes) else null
        val cleared = if (current) editFile(folder, "cleared-edits", MigrationFixture.cleared.changes) else null
        val recording = file(folder, "audio", audio, "object")
        val recoveryNotes = if (recovery) recoveryNotes() else emptyList()
        val additionalObjects = mutableListOf<FixtureDriveObject>()
        val date = MigrationFixture.CREATED + (locations.size - index) * 60_000L
        val entries = buildList {
            add(BackupArchiveEntry(note.log.portable(), "text", payload.reference(), formatting?.reference(),
                listOfNotNull(edits?.reference())))
            if (cleared != null) {
                add(BackupArchiveEntry(MigrationFixture.cleared.log.portable(), "text", null,
                    editChunks = listOf(cleared.reference())))
            }
            for ((log, changes) in recoveryNotes) {
                val text = file(folder, "${log.id}-text", log.text.toByteArray(), "object")
                val chunks = changes.chunked(EDITS_PER_CHUNK).mapIndexed { i, chunk ->
                    editFile(folder, "${log.id}-edits-$i", chunk)
                }
                additionalObjects.add(text)
                additionalObjects.addAll(chunks)
                add(BackupArchiveEntry(log.portable(), "text", text.reference(),
                    editChunks = chunks.map(FixtureDriveObject::reference)))
            }
            add(BackupArchiveEntry(
                BackupLog(MigrationFixture.VOICE_ID, MigrationFixture.CREATED, MigrationFixture.ZONE, durationMillis = 500L),
                "voice", recording.reference(),
            ))
        }
        val manifest = BackupArchive(date, entries, version = if (current) 2 else 1)
        buildList {
            add(file(folder, "manifest", manifest.json().toString().toByteArray(), "manifest",
                mapOf("dateMillis" to date.toString(), "entryCount" to entries.size.toString())))
            add(recording)
            if (!missing) {
                add(if (corrupt) payload.copy(bytes = payload.bytes.copyOf().apply { this[0] = 0 }) else payload)
            }
            addAll(listOfNotNull(formatting, edits, cleared))
            addAll(additionalObjects)
        }
    }.associateBy { it.metadata.id }

    override fun folder(create: Boolean): String? = RECOVERY_FOLDER.takeIf { replacementUploads != null }

    override fun backupLocations(): Map<String, String> = locations

    override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> =
        (objects.values.map { it.metadata } + replacementUploads?.listFiles().orEmpty().mapNotNull { uploaded(it.name) }).filter {
            parent in it.parents && (name == null || it.name == name) && (role == null || it.properties["role"] == role)
        }

    override fun metadata(id: String): RemoteBackupFile = objects[id]?.metadata ?: uploaded(id) ?: throw DriveResponseException(404)

    override fun download(id: String, destination: File, maximumBytes: Long) {
        beforeDownload()
        require(metadata(id).size <= maximumBytes) { "Fixture object exceeds the allowed size." }
        val seed = objects[id]
        if (seed != null) destination.writeBytes(seed.bytes)
        else checkNotNull(uploadedContent(id)).copyTo(destination, overwrite = true)
    }

    override fun upload(
        parent: String,
        name: String,
        mime: String,
        file: File,
        properties: Map<String, String>,
    ): RemoteBackupFile {
        val root = checkNotNull(replacementUploads) { "Fixture generations are read-only." }
        require(parent == RECOVERY_FOLDER)
        check(root.isDirectory || root.mkdirs())
        val id = UUID.randomUUID().toString()
        val pending = Files.createTempDirectory(root.toPath(), "pending-").toFile()
        try {
            val payload = file.copyTo(File(pending, "content"))
            File(pending, "metadata.json").writeText(JSONObject()
                .put("name", name).put("mime", mime).put("sha256", payload.backupSha256())
                .put("properties", JSONObject(properties)).toString())
            Files.move(pending.toPath(), File(root, id).toPath(), StandardCopyOption.ATOMIC_MOVE)
            return metadata(id)
        } finally {
            pending.deleteRecursively()
        }
    }

    private fun uploadedContent(id: String): File? = replacementUploads
        ?.takeIf { id.matches(uploadId) }
        ?.let { File(File(it, id), "content").takeIf(File::isFile) }

    private fun uploaded(id: String): RemoteBackupFile? {
        val payload = uploadedContent(id) ?: return null
        val fields = JSONObject(File(checkNotNull(payload.parentFile), "metadata.json").readText())
        val properties = fields.getJSONObject("properties")
        return RemoteBackupFile(id, fields.getString("name"), payload.length(), fields.getString("sha256"),
            mimeType = fields.getString("mime"), parents = listOf(RECOVERY_FOLDER),
            properties = properties.keys().asSequence().associateWith(properties::getString))
    }

    private fun recoveryNotes(): List<MigrationNote> {
        val date = MigrationFixture.CREATED
        fun oldText(id: String, text: String) = MigrationNote(
            TextLog(id, date, MigrationFixture.ZONE, null, text, date, false, legacyUpdatedAt = true),
            listOf(NoteChange.baseline(text, date)),
        )
        val piece = "雪🌱"
        val history = List(EDITS_PER_CHUNK + 1) { index ->
            val sequence = index + 1
            val group = if (index < EDITS_PER_CHUNK) 1 else sequence
            NoteChange(sequence, group, date + sequence, "insert", index * piece.length, "", piece, MigrationFixture.EDIT_GAP)
        }
        val longNote = MigrationNote(
            TextLog(MigrationFixture.LONG_RECOVERY_ID, date, MigrationFixture.ZONE, null,
                piece.repeat(history.size), history.last().atMillis, false),
            history,
        )
        val retiredId = if (replacementUploads == null) MigrationFixture.STAGING_DELETE_ID else "fixture-retired"
        return listOf(oldText(retiredId, MigrationFixture.STAGING_DELETE_TEXT),
            oldText(MigrationFixture.PRE_SYNC_ID, MigrationFixture.PRE_SYNC_TEXT), longNote)
    }

    private fun editFile(folder: String, name: String, changes: List<NoteChange>) =
        file(folder, name, changes.joinToString("\n", postfix = "\n") { it.backupJson().toString() }.toByteArray(), "object")

    private fun file(
        folder: String,
        name: String,
        bytes: ByteArray,
        role: String,
        properties: Map<String, String> = emptyMap(),
    ): FixtureDriveObject {
        val checksum = sha256(bytes.inputStream())
        return FixtureDriveObject(RemoteBackupFile(
            id = "$folder-$name", name = name, size = bytes.size.toLong(), sha256 = checksum,
            parents = listOf(folder), properties = properties + mapOf("role" to role, "sha256" to checksum),
        ), bytes)
    }

    private fun TextLog.portable() = BackupLog(id, startedAtMillis, zoneId, text = text, updatedAtMillis = updatedAtMillis)

    private companion object {
        const val RECOVERY_FOLDER = "fixture-recovery"
        val uploadId = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
    }
}
