package io.github.twocoolchampion.activitylogger

import java.io.File

private data class FixtureDriveObject(val metadata: RemoteBackupFile, val bytes: ByteArray) {
    fun reference() = BackupObject(metadata.id, metadata.size, checkNotNull(metadata.sha256))
}

/** Read-only synthetic Drive generations. No account, transport, or external directory is used. */
internal class MigrationFixtureDrive(
    audio: ByteArray,
    includeRecoveryGeneration: Boolean = false,
    private val beforeDownload: () -> Unit,
) : BackupRemote {
    private val locations = linkedMapOf(
        "fixture-v2" to "Fixture v2",
        "fixture-v1" to "Fixture v1",
        "fixture-missing" to "Fixture missing object",
        "fixture-corrupt" to "Fixture corrupt object",
    ).apply {
        if (includeRecoveryGeneration) put("fixture-recovery", "Fixture recovery v2")
    }
    private val objects = locations.keys.flatMapIndexed { index, folder ->
        val recovery = folder == "fixture-recovery"
        val current = folder == "fixture-v2" || recovery
        val missing = folder == "fixture-missing"
        val corrupt = folder == "fixture-corrupt"
        val note = if (current) MigrationFixture.formatted else MigrationFixture.legacy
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

    override fun folder(create: Boolean): String? = null

    override fun backupLocations(): Map<String, String> = locations

    override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> =
        objects.values.map { it.metadata }.filter {
            parent in it.parents && (name == null || it.name == name) && (role == null || it.properties["role"] == role)
        }

    override fun metadata(id: String): RemoteBackupFile = objectWithId(id).metadata

    override fun download(id: String, destination: File, maximumBytes: Long) {
        beforeDownload()
        val bytes = objectWithId(id).bytes
        require(bytes.size.toLong() <= maximumBytes) { "Fixture object exceeds the allowed size." }
        destination.writeBytes(bytes)
    }

    override fun upload(parent: String, name: String, mime: String, file: File, properties: Map<String, String>):
        RemoteBackupFile = error("Fixture generations are read-only.")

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
        return listOf(oldText(MigrationFixture.STAGING_DELETE_ID, MigrationFixture.STAGING_DELETE_TEXT),
            oldText(MigrationFixture.PRE_SYNC_ID, MigrationFixture.PRE_SYNC_TEXT), longNote)
    }

    private fun objectWithId(id: String): FixtureDriveObject = objects[id] ?: throw DriveResponseException(404)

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
}
