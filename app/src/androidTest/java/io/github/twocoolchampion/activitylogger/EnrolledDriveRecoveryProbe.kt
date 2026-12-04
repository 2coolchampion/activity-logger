package io.github.twocoolchampion.activitylogger

import android.content.Context
import java.nio.file.Files

internal fun verifySeparateDriveRecovery(context: Context) {
    val root = Files.createTempDirectory(context.cacheDir.toPath(), "enrolled-drive-probe-").toFile()
    try {
        val recording = context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() }
        val drive = MigrationFixtureDrive(recording) {}
        val engine = BackupEngine(drive, root, audioFile = { error("Recovery must use the backup's audio") })
        val backup = engine.generations().single { it.folderId == "fixture-v2" }
        val accepted = MigrationFixture.formatted.log.copy(text = "Accepted cloud copy", formatJson = "")
        val versions = mapOf(accepted.id to accepted)
        val recovery = EnrolledDriveRecovery(context, root, engine)

        val inspected = recovery.inspect(backup, versions, setOf(MigrationFixture.CLEARED_ID))
        val active = inspected.single { it.original.id == accepted.id }
        check(active.state == RecoveryDisposition.ACCEPTED && active.accepted == accepted)
        check((active.original as TextLog).text == MigrationFixture.FORMATTED_TEXT)
        check(active.history == MigrationFixture.formatted.changes)
        val retired = inspected.single { it.original.id == MigrationFixture.CLEARED_ID }
        check(retired.state == RecoveryDisposition.RETIRED && retired.accepted == null)
        val voice = inspected.single { it.original.id == MigrationFixture.VOICE_ID }
        check(voice.state == RecoveryDisposition.RECORDING && checkNotNull(voice.audio).readBytes().contentEquals(recording))
        verifyRestoredRecording(checkNotNull(voice.audio))

        val reopened = EnrolledDriveRecovery(context, root, engine)
        check(reopened.inspect(backup, versions, setOf(MigrationFixture.CLEARED_ID)) == inspected)
        val legacy = engine.generations().single { it.folderId == "fixture-v1" }
        val unknown = reopened.inspect(legacy, versions, emptySet()).single { it.original.id == MigrationFixture.LEGACY_ID }
        check(unknown.state == RecoveryDisposition.UNVERIFIED)
        val oldNote = unknown.original as TextLog
        check(oldNote.legacyUpdatedAt && oldNote.updatedAtMillis == MigrationFixture.LEGACY_SAVE)
        check(unknown.history == MigrationFixture.legacy.changes)
        for (folder in listOf("fixture-missing", "fixture-corrupt")) {
            val damaged = engine.generations().single { it.folderId == folder }
            check(runCatching { reopened.inspect(damaged, versions, emptySet()) }.isFailure)
            check(reopened.inspect(backup, versions, setOf(MigrationFixture.CLEARED_ID)) == inspected)
        }
    } finally {
        root.deleteRecursively()
    }
}
