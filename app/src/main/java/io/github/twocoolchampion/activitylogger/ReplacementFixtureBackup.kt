package io.github.twocoolchampion.activitylogger

import android.content.Context
import java.io.File

/** Reuses verified recovery and backup generation handling inside the disposable replacement journal. */
internal class ReplacementFixtureBackup(
    context: Context,
    root: File,
    private val history: VoiceHistory,
    private val enrollment: () -> ReplacementEnrollment?,
) {
    val engine by lazy {
        BackupEngine(
            MigrationFixtureDrive(context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() },
                replacementUploads = File(root, "fixture-drive")) {},
            File(root, "backup-staging"), history::audioFile,
        )
    }
    private val recovery by lazy { EnrolledDriveRecovery(context, File(root, "drive-recovery"), engine) }

    fun generations(): List<BackupGeneration> = engine.generations()

    @Synchronized
    fun backUp(): BackupCommit = engine.backUp(history.backupEntries())

    fun inspect(generation: BackupGeneration): List<RecoveredDriveEntry> {
        val joined = checkNotNull(enrollment()) { "Join the fixture journal before inspecting a backup." }
        history.replacementRecoveryCheckpoint()?.let { checkpoint ->
            return recovery.inspect(generation, checkpoint.accepted, checkpoint.retired)
        }
        // Consult the Worker when the local rows cannot represent the accepted checkpoint.
        val snapshot = ReplacementClient(joined.connection).snapshot(joined.journalId)
        val accepted = snapshot.notes.mapNotNull { entry -> entry.note?.log?.let { entry.id to it } }.toMap()
        val retired = snapshot.notes.filter { it.note == null }.mapTo(mutableSetOf(), AcceptedText::id)
        return recovery.inspect(generation, accepted, retired)
    }
}
