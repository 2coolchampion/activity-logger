package io.github.twocoolchampion.activitylogger

import android.content.Context
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal enum class RecoveryDisposition {
    ACCEPTED, RETIRED, UNVERIFIED, RECORDING,
}

internal data class RecoveredDriveEntry(
    val original: JournalEntry,
    val state: RecoveryDisposition,
    val history: List<NoteChange> = emptyList(),
    val accepted: TextLog? = null,
    val audio: File? = null,
)

/** Verified generations live alongside the enrolled journal in their own SQLite and audio directories. */
internal class EnrolledDriveRecovery(
    private val context: Context,
    private val root: File,
    private val engine: BackupEngine,
) {
    @Synchronized
    fun inspect(
        generation: BackupGeneration,
        accepted: Map<String, TextLog>,
        retired: Set<String>,
    ): List<RecoveredDriveEntry> {
        require(accepted.keys.none { it in retired })
        val identity = sha256("${generation.folderId}\n${generation.id}".byteInputStream())
        val stored = File(root, identity)
        if (!stored.isDirectory) {
            check(root.isDirectory || root.mkdirs()) { "Could not create separate recovery storage." }
            val pending = Files.createTempDirectory(root.toPath(), "recovering-").toFile()
            try {
                withJournal(pending) { it.restoreGeneration(generation, activateWith = { commit -> commit() }) { engine } }
                Files.move(pending.toPath(), stored.toPath(), StandardCopyOption.ATOMIC_MOVE)
            } finally {
                pending.deleteRecursively()
            }
        }
        return withJournal(stored) { journal ->
            journal.journalSnapshot().map { entry ->
                when (entry) {
                    is TextLog -> {
                        val current = accepted[entry.id]
                        val state = when {
                            current != null -> RecoveryDisposition.ACCEPTED
                            entry.id in retired -> RecoveryDisposition.RETIRED
                            else -> RecoveryDisposition.UNVERIFIED
                        }
                        RecoveredDriveEntry(entry, state, journal.noteChanges(entry.id), accepted = current)
                    }
                    is VoiceLog -> RecoveredDriveEntry(
                        entry, RecoveryDisposition.RECORDING, audio = journal.audioFile(entry.id),
                    )
                }
            }
        }
    }

    private fun <T> withJournal(directory: File, action: (VoiceHistory) -> T): T {
        val journal = VoiceHistory(MigrationFixtureContext(context, directory))
        return try {
            journal.open()
            action(journal)
        } finally {
            journal.close()
        }
    }
}
