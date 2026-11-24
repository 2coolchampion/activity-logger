package io.github.twocoolchampion.activitylogger

import java.io.File

/** Verified import data backed by the restore directory owned by VoiceHistory. */
internal data class StagedJournal(val logs: List<StagedLog>)

internal data class StagedLog(val metadata: BackupLog, val note: StagedNote? = null)

internal class StagedNote(
    private val contentFile: File?,
    private val formattingFile: File?,
    private val historyFile: File,
    val legacyUpdatedAt: Boolean = false,
) {
    fun text(): String = contentFile?.readUtf8().orEmpty()

    fun formatJson(): String = formattingFile?.readUtf8().orEmpty()

    fun forEachChange(action: (NoteChange) -> Unit) {
        visitBackupEdits(historyFile) { _, change -> action(change) }
    }
}
